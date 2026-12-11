/**
 * RUNNER: vitest — both file image viewers (editor side panel and file-tree
 * modal) zoom like the chat lightbox: zoom out / % / zoom in / fit, and
 * crop mode leaves the zoomed view for the plain fitted image.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authenticatedFetch = vi.fn();
vi.mock('../../utils/api', () => ({
  authenticatedFetch: (...a: unknown[]) => authenticatedFetch(...a),
  fileContentUrl: (projectId: string, path: string) => `/content/${projectId}${path}`,
  api: { readFileBlob: vi.fn() },
}));
vi.mock('../document-sharing/DocumentShareButton', () => ({ default: () => null }));
vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ar' } }),
}));

import ImageViewer from '../file-tree/view/ImageViewer';
import CodeEditorMediaPreview from '../code-editor/view/subcomponents/CodeEditorMediaPreview';

const labels = {
  loading: 'loading', error: 'error', openInNewTab: 'open', fullscreen: 'fs', exitFullscreen: 'xfs', close: 'close',
};
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

/** A tall screenshot in a 400×800 panel: fits to the panel width (400 / 1200 = 33%). */
const stubbed: Array<[object, string, PropertyDescriptor | undefined]> = [];
function stubGetter(target: object, key: string, value: number) {
  stubbed.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
  Object.defineProperty(target, key, { configurable: true, get: () => value });
}

const viewers = {
  sidePanel: () => render(
    <CodeEditorMediaPreview
      file={{ name: 'dashboard-preview.png', path: '/p/dashboard-preview.png' } as never}
      kind="image"
      projectId="proj-1"
      isSidebar
      isFullscreen={false}
      onClose={() => {}}
      onToggleFullscreen={() => {}}
      labels={labels}
    />,
  ),
  fileTree: () => render(
    <ImageViewer
      file={{ name: 'dashboard-preview.png', path: '/p/dashboard-preview.png', projectId: 'proj-1' } as never}
      onClose={() => {}}
    />,
  ),
};

async function renderLoaded(renderViewer: () => unknown) {
  renderViewer();
  await flush();
  const img = screen.getByRole('img') as HTMLImageElement;
  fireEvent.load(img);
  return img;
}

const percent = () => screen.getByRole('toolbar', { name: 'images.toolbar' }).querySelector('bdi')?.textContent;
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

describe.each(Object.entries(viewers))('%s image zoom', (_label, renderViewer) => {
  beforeEach(() => {
    authenticatedFetch.mockReset();
    authenticatedFetch.mockImplementation(async () => new Response(new Blob(['x'], { type: 'image/png' })));
    URL.createObjectURL = vi.fn(() => 'blob:img');
    URL.revokeObjectURL = vi.fn();
    stubGetter(HTMLImageElement.prototype, 'naturalWidth', 1200);
    stubGetter(HTMLImageElement.prototype, 'naturalHeight', 9000);
    stubGetter(HTMLElement.prototype, 'clientWidth', 400);
    stubGetter(HTMLElement.prototype, 'clientHeight', 800);
  });
  afterEach(() => {
    cleanup();
    while (stubbed.length) {
      const [target, key, descriptor] = stubbed.pop()!;
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else delete (target as Record<string, unknown>)[key];
    }
    vi.restoreAllMocks();
  });

  it('shows zoom out, the zoom percentage, zoom in and fit', async () => {
    const img = await renderLoaded(renderViewer);
    expect(img.style.width).toBe('400px');
    expect(percent()).toBe('33%');
    expect(button('images.zoomOut').disabled).toBe(true);
    expect(button('images.zoomIn').disabled).toBe(false);
    expect(button('images.resetZoom').disabled).toBe(true);
  });

  it('zooms in and out by one step and fit returns to the fitted width', async () => {
    const img = await renderLoaded(renderViewer);
    fireEvent.click(button('images.zoomIn'));
    expect(img.style.width).toBe('500px');
    expect(percent()).toBe('42%');
    fireEvent.click(button('images.zoomIn'));
    expect(percent()).toBe('52%');
    fireEvent.click(button('images.zoomOut'));
    expect(percent()).toBe('42%');
    expect(button('images.resetZoom').disabled).toBe(false);
    fireEvent.click(button('images.resetZoom'));
    expect(img.style.width).toBe('400px');
    expect(percent()).toBe('33%');
  });

  it('ctrl+wheel zooms the image, a plain wheel does not', async () => {
    const img = await renderLoaded(renderViewer);
    fireEvent.wheel(img, { deltaY: 100 });
    expect(img.style.width).toBe('400px');
    fireEvent.wheel(img, { deltaY: -100, ctrlKey: true });
    expect(parseFloat(img.style.width)).toBeGreaterThan(400);
  });

  it('crop mode hides the zoom controls and shows the fitted image', async () => {
    await renderLoaded(renderViewer);
    fireEvent.click(button('imageTools.crop'));
    expect(screen.queryByRole('toolbar', { name: 'images.toolbar' })).toBeNull();
    expect(screen.getByRole('button', { name: 'imageTools.downloadCropped' })).toBeTruthy();
  });
});
