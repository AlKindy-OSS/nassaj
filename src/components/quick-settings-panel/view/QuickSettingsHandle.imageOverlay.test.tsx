/**
 * RUNNER: vitest — the quick-settings edge handle steps aside while an
 * enlarged image (chat lightbox or file-tree image modal) covers the screen,
 * and always comes back when that overlay closes or unmounts.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ar' } }),
}));
const authenticatedFetch = vi.fn();
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: (...a: unknown[]) => authenticatedFetch(...a),
  api: { readFileBlob: vi.fn() },
}));

import ImageLightbox from '../../chat/view/subcomponents/ImageLightbox';
import ImageViewer from '../../file-tree/view/ImageViewer';

import QuickSettingsHandle from './QuickSettingsHandle';

const handleName = 'quickSettings.dragHandle.openPanel';
const Handle = () => (
  <QuickSettingsHandle isOpen={false} isDragging={false} style={{ top: '50%' }}
    onClick={() => {}} onMouseDown={() => {}} onTouchStart={() => {}} />
);

function LightboxHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Handle />
      <button type="button" onClick={() => setOpen(true)}>open-image</button>
      {open && <ImageLightbox src="blob:https://app.example/1" alt="img" onClose={() => setOpen(false)} />}
    </>
  );
}

const handle = () => screen.queryByRole('button', { name: handleName });

describe('QuickSettingsHandle while an image is enlarged', () => {
  beforeEach(() => {
    authenticatedFetch.mockReset();
    authenticatedFetch.mockImplementation(async () => new Response(new Blob(['x'], { type: 'image/png' })));
    URL.createObjectURL = vi.fn(() => 'blob:img');
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(cleanup);

  it('hides while the lightbox is open and returns after Escape', () => {
    render(<LightboxHarness />);
    expect(handle()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'open-image' }));
    expect(handle()).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(handle()).not.toBeNull();
  });

  it('returns after the close button', () => {
    render(<LightboxHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'open-image' }));
    expect(handle()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'images.closePreview' }));
    expect(handle()).not.toBeNull();
  });

  it('returns when the lightbox unmounts abruptly', () => {
    const { rerender } = render(
      <><Handle /><ImageLightbox src="blob:https://app.example/1" onClose={() => {}} /></>,
    );
    expect(handle()).toBeNull();
    rerender(<Handle />);
    expect(handle()).not.toBeNull();
  });

  it('stays hidden until the last of two overlays closes', () => {
    const { rerender } = render(
      <>
        <Handle />
        <ImageLightbox src="blob:https://app.example/1" onClose={() => {}} />
        <ImageViewer file={{ name: 'a.png', path: '/p/a.png', projectId: 'p1' } as never} onClose={() => {}} />
      </>,
    );
    expect(handle()).toBeNull();
    rerender(<><Handle /><ImageViewer file={{ name: 'a.png', path: '/p/a.png', projectId: 'p1' } as never} onClose={() => {}} /></>);
    expect(handle()).toBeNull();
    rerender(<Handle />);
    expect(handle()).not.toBeNull();
  });

  it('hides while the file-tree image modal is open', async () => {
    const { rerender } = render(
      <><Handle /><ImageViewer file={{ name: 'a.png', path: '/p/a.png', projectId: 'p1' } as never} onClose={() => {}} /></>,
    );
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(handle()).toBeNull();
    rerender(<Handle />);
    expect(handle()).not.toBeNull();
  });
});
