/**
 * Acceptance tests for the lightbox image editor: crop / draw, then attach the
 * result to the chat composer or download it as a PNG.
 */
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// react-easy-crop needs real layout; a stub reports a fixed crop area instead.
vi.mock('react-easy-crop', () => ({
  default: ({ onCropComplete }: { onCropComplete: (a: unknown, b: unknown) => void }) => (
    <button type="button" onClick={() => onCropComplete({}, { x: 0, y: 0, width: 10, height: 10 })}>
      stub-crop-area
    </button>
  ),
}));
vi.mock('react-easy-crop/react-easy-crop.css', () => ({}));
vi.mock('../../utils/cropImage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/cropImage')>()),
  getCroppedFile: vi.fn(async () => new File(['cropped'], 'image-cropped.png', { type: 'image/png' })),
}));

import { ComposerAttachContext, MAX_IMAGE_BYTES } from '../../context/ComposerAttachContext';
import type { ComposerAttach } from '../../context/ComposerAttachContext';

import ImageLightbox from './ImageLightbox';

const SRC = 'blob:http://localhost/source-image';

/** jsdom has no PointerEvent; a MouseEvent subclass carries the fields we read. */
class TestPointerEvent extends MouseEvent {
  pointerId: number;
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? 'mouse';
  }
}

const fakeContext = () => ({
  clearRect: vi.fn(), drawImage: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
  quadraticCurveTo: vi.fn(), stroke: vi.fn(), fillRect: vi.fn(), fillStyle: '',
  strokeStyle: '', lineWidth: 1, lineCap: 'butt', lineJoin: 'miter',
});

let objectUrlCount = 0;

beforeEach(() => {
  objectUrlCount = 0;
  vi.stubGlobal('PointerEvent', TestPointerEvent);
  // jsdom's Response drops a Blob's type, so a plain object stands in for it.
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
  })));
  URL.createObjectURL = vi.fn(() => `blob:http://localhost/edit-${++objectUrlCount}`);
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation(() => fakeContext() as unknown as CanvasRenderingContext2D);
  HTMLCanvasElement.prototype.toBlob = function toBlob(callback: BlobCallback, type?: string) {
    callback(new Blob(['annotated'], { type: type ?? 'image/png' }));
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0 } as DOMRect);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderLightbox(attach: ComposerAttach | null, onClose = vi.fn()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ComposerAttachContext.Provider value={attach}>{children}</ComposerAttachContext.Provider>
  );
  render(<ImageLightbox src={SRC} alt="screenshot.png" onClose={onClose} />, { wrapper });
  return onClose;
}

/** Open the draw editor and let its picture "load" at 400×200. */
async function openDrawEditor(width = 400, height = 200) {
  fireEvent.click(screen.getByRole('button', { name: 'imageEdit.draw' }));
  const picture = await screen.findByTestId('draw-image');
  Object.defineProperty(picture, 'naturalWidth', { configurable: true, value: width });
  Object.defineProperty(picture, 'naturalHeight', { configurable: true, value: height });
  fireEvent.load(picture);
  return screen.getByTestId('draw-canvas') as HTMLCanvasElement;
}

function drawStroke(canvas: HTMLCanvasElement, from: [number, number], to: [number, number]) {
  act(() => {
    canvas.dispatchEvent(new TestPointerEvent('pointerdown', { clientX: from[0], clientY: from[1], bubbles: true, button: 0 }));
    canvas.dispatchEvent(new TestPointerEvent('pointermove', { clientX: to[0], clientY: to[1], bubbles: true }));
    canvas.dispatchEvent(new TestPointerEvent('pointerup', { clientX: to[0], clientY: to[1], bubbles: true }));
  });
}

describe('lightbox image editor', () => {
  it('opening an image shows Crop and Draw buttons', () => {
    renderLightbox(null);
    expect(screen.getByRole('button', { name: 'imageEdit.crop' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'imageEdit.draw' })).toBeDefined();
  });

  it('drawing then Attach adds a new image attachment to the composer', async () => {
    const attachImage = vi.fn((_file: File) => 'attached' as const);
    const onClose = renderLightbox({ attachImage });
    const canvas = await openDrawEditor();
    expect(canvas.width).toBe(400);
    expect(canvas.style.touchAction).toBe('none');
    drawStroke(canvas, [10, 10], [100, 50]);

    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.done' }));
    fireEvent.click(await screen.findByRole('button', { name: 'imageEdit.attach' }));

    await waitFor(() => expect(attachImage).toHaveBeenCalledTimes(1));
    const file = attachImage.mock.calls[0][0] as File;
    expect(file).toBeInstanceOf(File);
    expect(file.type).toBe('image/png');
    expect(file.name).toMatch(/\.png$/);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Download produces a png download', async () => {
    renderLightbox(null);
    const canvas = await openDrawEditor();
    drawStroke(canvas, [10, 10], [100, 50]);
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.done' }));

    const link = await screen.findByRole('link', { name: 'imageEdit.download' });
    expect(link.getAttribute('download')).toMatch(/\.png$/);
    expect(link.getAttribute('href')).toMatch(/^blob:/);
    // No composer reachable here, so Attach is hidden rather than failing.
    expect(screen.queryByRole('button', { name: 'imageEdit.attach' })).toBeNull();
  });

  it('undo removes the last stroke', async () => {
    renderLightbox(null);
    const canvas = await openDrawEditor();
    const undo = screen.getByRole('button', { name: 'imageEdit.undo' }) as HTMLButtonElement;
    expect(undo.disabled).toBe(true);

    drawStroke(canvas, [10, 10], [100, 50]);
    drawStroke(canvas, [20, 20], [150, 80]);
    expect(canvas.dataset.strokeCount).toBe('2');

    fireEvent.click(undo);
    expect(canvas.dataset.strokeCount).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.clear' }));
    expect(canvas.dataset.strokeCount).toBe('0');
  });

  it('maps pointer positions to the natural image resolution', async () => {
    renderLightbox(null);
    const canvas = await openDrawEditor();
    drawStroke(canvas, [50, 25], [100, 50]);
    expect(canvas.dataset.lastPoint).toBe('200,100');
  });

  it('Escape closes the editor first, then the lightbox', async () => {
    const onClose = renderLightbox(null);
    await openDrawEditor();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('draw-canvas')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps Tab focus inside the open editor', async () => {
    renderLightbox(null);
    await openDrawEditor();
    const editor = screen.getByRole('dialog', { name: 'imageEdit.drawTitle' });
    for (let i = 0; i < 12; i += 1) {
      fireEvent.keyDown(document, { key: 'Tab' });
      expect(editor.contains(document.activeElement)).toBe(true);
    }
  });

  it('shows a visible error when the image cannot be fetched', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, blob: async () => new Blob() })));
    renderLightbox(null);
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.draw' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('imageEdit.loadError');
    expect(screen.queryByTestId('draw-canvas')).toBeNull();
  });

  it('refuses to attach a result over the composer size limit with a visible error', async () => {
    const attachImage = vi.fn((_file: File) => 'too-large' as const);
    const onClose = renderLightbox({ attachImage });
    const canvas = await openDrawEditor();
    drawStroke(canvas, [10, 10], [100, 50]);
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.done' }));
    fireEvent.click(await screen.findByRole('button', { name: 'imageEdit.attach' }));
    expect((await screen.findByRole('alert')).textContent).toContain('imageEdit.tooLarge');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('crop then Attach adds the cropped PNG to the composer', async () => {
    const attachImage = vi.fn((_file: File) => 'attached' as const);
    const onClose = renderLightbox({ attachImage });
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.crop' }));
    fireEvent.click(await screen.findByRole('button', { name: 'stub-crop-area' }));
    fireEvent.click(screen.getByRole('button', { name: 'imageCrop.confirm' }));

    fireEvent.click(await screen.findByRole('button', { name: 'imageEdit.attach' }));
    await waitFor(() => expect(attachImage).toHaveBeenCalledTimes(1));
    expect((attachImage.mock.calls[0][0] as File).type).toBe('image/png');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('attaching a 12MP drawing shrinks it to a JPEG under the composer limit', async () => {
    // Encoded size model: PNG half a byte per pixel, JPEG grows with quality.
    HTMLCanvasElement.prototype.toBlob = function toBlob(callback: BlobCallback, type?: string, quality?: number) {
      const pixels = this.width * this.height;
      const bytes = type === 'image/jpeg' ? Math.round(pixels * (quality ?? 0.92) * 1.5) : Math.round(pixels / 2);
      callback(new Blob([new Uint8Array(bytes)], { type: type ?? 'image/png' }));
    };
    const proto = HTMLImageElement.prototype as HTMLImageElement & { decode?: () => Promise<void> };
    const originalDecode = proto.decode;
    proto.decode = async () => undefined;
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(4000);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(3000);
    try {
      const attachImage = vi.fn((file: File) => (file.size > MAX_IMAGE_BYTES ? 'too-large' as const : 'attached' as const));
      const onClose = renderLightbox({ attachImage });
      const canvas = await openDrawEditor(4000, 3000);
      drawStroke(canvas, [10, 10], [100, 50]);
      fireEvent.click(screen.getByRole('button', { name: 'imageEdit.done' }));
      const link = await screen.findByRole('link', { name: 'imageEdit.download' });
      expect(link.getAttribute('download')).toMatch(/\.png$/);

      fireEvent.click(screen.getByRole('button', { name: 'imageEdit.attach' }));
      await waitFor(() => expect(attachImage).toHaveBeenCalledTimes(1));
      const file = attachImage.mock.calls[0][0] as File;
      expect(file.type).toBe('image/jpeg');
      expect(file.size).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      proto.decode = originalDecode;
    }
  });

  it('shows a visible error when the composer already holds the image limit', async () => {
    const attachImage = vi.fn((_file: File) => 'limit' as const);
    const onClose = renderLightbox({ attachImage });
    const canvas = await openDrawEditor();
    drawStroke(canvas, [10, 10], [100, 50]);
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.done' }));
    fireEvent.click(await screen.findByRole('button', { name: 'imageEdit.attach' }));
    expect((await screen.findByRole('alert')).textContent).toContain('imageEdit.attachLimit');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('while the image loads, the status is announced and focus stays on the pressed button', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)));
    renderLightbox(null);
    const crop = screen.getByRole('button', { name: 'imageEdit.crop' });
    crop.focus();
    fireEvent.click(crop);

    expect(screen.getByRole('status').textContent).toContain('imageEdit.loading');
    expect(document.activeElement).toBe(crop);
    expect(crop.getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });

  it('revokes the blob URL of a load that finishes after the lightbox closed', async () => {
    let resolveFetch: (value: unknown) => void = () => undefined;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; })));
    renderLightbox(null);
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.draw' }));
    cleanup();
    await act(async () => {
      resolveFetch({ ok: true, status: 200, blob: async () => new Blob(['png'], { type: 'image/png' }) });
    });
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/edit-1'));
  });

  it('decodes a data: URL locally instead of fetching it', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const attachImage = vi.fn((_file: File) => 'attached' as const);
    render(
      <ComposerAttachContext.Provider value={{ attachImage }}>
        <ImageLightbox src="data:image/png;base64,iVBORw0KGgo=" alt="dot.png" onClose={vi.fn()} />
      </ComposerAttachContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.draw' }));
    expect(await screen.findByTestId('draw-image')).toBeDefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('repaints only the new segment while the pen moves', async () => {
    renderLightbox(null);
    const canvas = await openDrawEditor();
    const ctx = fakeContext();
    vi.spyOn(canvas, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    act(() => {
      canvas.dispatchEvent(new TestPointerEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true, button: 0 }));
    });
    ctx.clearRect.mockClear();
    ctx.stroke.mockClear();
    act(() => {
      for (let x = 20; x <= 100; x += 10) {
        canvas.dispatchEvent(new TestPointerEvent('pointermove', { clientX: x, clientY: 20, bubbles: true }));
      }
    });
    expect(ctx.clearRect).not.toHaveBeenCalled();
    expect(ctx.stroke).toHaveBeenCalledTimes(9);
  });
});
