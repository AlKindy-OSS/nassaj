/**
 * RUNNER: vitest — both image viewers (file-tree modal and editor side panel)
 * offer Download, and Crop for raster images; Escape leaves crop mode.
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

const viewers = {
  fileTree: (name: string) => render(
    <ImageViewer file={{ name, path: `/p/${name}`, projectId: 'proj-1' } as never} onClose={() => {}} />,
  ),
  sidePanel: (name: string) => render(
    <CodeEditorMediaPreview
      file={{ name, path: `/p/${name}` } as never}
      kind="image"
      projectId="proj-1"
      isSidebar
      isFullscreen={false}
      onClose={() => {}}
      onToggleFullscreen={() => {}}
      labels={labels}
    />,
  ),
};

describe.each(Object.entries(viewers))('%s image viewer tools', (_label, renderViewer) => {
  let clicked: HTMLAnchorElement[] = [];
  beforeEach(() => {
    clicked = [];
    authenticatedFetch.mockReset();
    authenticatedFetch.mockImplementation(async () => new Response(new Blob(['x'], { type: 'image/png' })));
    URL.createObjectURL = vi.fn(() => 'blob:img');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('downloads the loaded image under its original file name', async () => {
    renderViewer('photo.png');
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'imageTools.download' }));
    expect(clicked).toHaveLength(1);
    expect(clicked[0].getAttribute('download')).toBe('photo.png');
    expect(clicked[0].getAttribute('href')).toBe('blob:img');
  });

  it('enters crop mode and Escape cancels it', async () => {
    renderViewer('photo.png');
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'imageTools.crop' }));
    expect(screen.getByRole('button', { name: 'imageTools.downloadCropped' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'imageTools.aspect.free' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'imageTools.downloadCropped' })).toBeNull();
  });

  it('offers download only for svg', async () => {
    renderViewer('icon.svg');
    await flush();
    expect(screen.getByRole('button', { name: 'imageTools.download' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'imageTools.crop' })).toBeNull();
  });
});
