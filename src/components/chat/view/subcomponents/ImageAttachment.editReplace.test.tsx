/**
 * Editing a not-yet-sent composer attachment (lightbox → draw/crop → Attach)
 * must REPLACE that attachment in place, not add another one. A picture opened
 * from an already-sent message keeps adding a new attachment (covered in
 * ImageLightbox.edit.test.tsx).
 */
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ComposerAttachContext, MAX_IMAGE_BYTES } from '../../context/ComposerAttachContext';
import type { ComposerAttach } from '../../context/ComposerAttachContext';
import { replaceAttachedImage } from '../../utils/replaceAttachedImage';

import ImageAttachment from './ImageAttachment';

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
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
  })));
  URL.createObjectURL = vi.fn(() => `blob:http://localhost/obj-${++objectUrlCount}`);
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

const png = (name: string) => new File(['x'], name, { type: 'image/png' });

let current: File[] = [];

/** A composer stand-in: the same list state and replace rule ChatInterface uses. */
function Composer({ initial, attach }: { initial: File[]; attach: ComposerAttach }) {
  const [images, setImages] = useState(initial);
  current = images;
  const bridge: ComposerAttach = {
    attachImage: (file) => {
      const outcome = attach.attachImage(file);
      if (outcome === 'attached') setImages((prev) => [...prev, file]);
      return outcome;
    },
  };
  return (
    <ComposerAttachContext.Provider value={bridge}>
      {images.map((file, index) => (
        <ImageAttachment key={`img-${index}`} file={file} onRemove={() => {}}
          onReplace={(next) => setImages((prev) => replaceAttachedImage(prev, file, next))} />
      ))}
    </ComposerAttachContext.Provider>
  );
}

async function drawAndPressAttach() {
  fireEvent.click(screen.getByRole('button', { name: 'imageEdit.draw' }));
  const picture = await screen.findByTestId('draw-image');
  Object.defineProperty(picture, 'naturalWidth', { configurable: true, value: 400 });
  Object.defineProperty(picture, 'naturalHeight', { configurable: true, value: 200 });
  fireEvent.load(picture);
  const canvas = screen.getByTestId('draw-canvas');
  act(() => {
    canvas.dispatchEvent(new TestPointerEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true, button: 0 }));
    canvas.dispatchEvent(new TestPointerEvent('pointermove', { clientX: 90, clientY: 50, bubbles: true }));
    canvas.dispatchEvent(new TestPointerEvent('pointerup', { clientX: 90, clientY: 50, bubbles: true }));
  });
  fireEvent.click(screen.getByRole('button', { name: 'imageEdit.done' }));
  fireEvent.click(await screen.findByRole('button', { name: 'imageEdit.attach' }));
}

describe('editing a pending composer attachment', () => {
  it('replaces the edited attachment in place instead of adding one', async () => {
    const originals = [png('a.png'), png('b.png'), png('c.png')];
    const attachImage = vi.fn((_file: File) => 'attached' as const);
    render(<Composer initial={originals} attach={{ attachImage }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview b.png' }));
    await drawAndPressAttach();

    await waitFor(() => expect(current[1]).not.toBe(originals[1]));
    expect(attachImage).not.toHaveBeenCalled();
    expect(current).toHaveLength(3);
    expect(current[0]).toBe(originals[0]);
    expect(current[2]).toBe(originals[2]);
    expect(current[1]).toBeInstanceOf(File);
    expect(current[1].type).toBe('image/png');
    // The lightbox closed once the edit was in place.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the original and shows the size refusal when the edit is too large', async () => {
    const originals = [png('a.png')];
    const attachImage = vi.fn((_file: File) => 'attached' as const);
    const huge = new Blob([new Uint8Array(MAX_IMAGE_BYTES + 1)], { type: 'image/png' });
    HTMLCanvasElement.prototype.toBlob = function toBlob(callback: BlobCallback) { callback(huge); };
    render(<Composer initial={originals} attach={{ attachImage }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview a.png' }));
    await drawAndPressAttach();

    expect(await screen.findByRole('alert')).toBeDefined();
    expect(current).toEqual(originals);
    expect(attachImage).not.toHaveBeenCalled();
  });
});

describe('replaceAttachedImage', () => {
  it('swaps by identity and keeps order', () => {
    const [a, b, c, d] = [png('a'), png('b'), png('c'), png('d')];
    expect(replaceAttachedImage([a, b, c], b, d)).toEqual([a, d, c]);
  });

  it('returns the same list when the original is gone', () => {
    const list = [png('a')];
    expect(replaceAttachedImage(list, png('gone'), png('d'))).toBe(list);
  });
});
