/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * Live refresh of inline media: an ETag change swaps in the new bytes without
 * a loading flash and frees the previous blob URL.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authenticatedFetch = vi.fn();
const readFileBlob = vi.fn();
vi.mock('../../../../utils/api', () => ({
  authenticatedFetch: (...a: unknown[]) => authenticatedFetch(...a),
  fileContentUrl: (projectId: string, path: string) => `/content/${projectId}${path}`,
  api: { readFileBlob: (...a: unknown[]) => readFileBlob(...a) },
}));
vi.mock('../../../document-sharing/DocumentShareButton', () => ({ default: () => null }));

import { FILE_CHANGE_POLL_MS } from '../../hooks/useFileChangeRevision';

import CodeEditorMediaPreview from './CodeEditorMediaPreview';

const labels = {
  loading: 'loading', error: 'error', openInNewTab: 'open', fullscreen: 'fs', exitFullscreen: 'xfs', close: 'close',
};
const image = (etag?: string) => new Response(new Blob(['png'], { type: 'image/png' }), {
  status: 200, headers: etag ? { ETag: etag } : {},
});
const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
const poll = () => act(() => vi.advanceTimersByTimeAsync(FILE_CHANGE_POLL_MS));
const renderPreview = () => render(
  <CodeEditorMediaPreview
    file={{ name: 'a.png', path: '/p/a.png' } as never}
    kind="image"
    projectId="proj-1"
    isSidebar
    isFullscreen={false}
    onClose={() => {}}
    onToggleFullscreen={() => {}}
    labels={labels}
  />,
);

describe('CodeEditorMediaPreview live refresh', () => {
  let urls = 0;
  const revoked: string[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    urls = 0;
    revoked.length = 0;
    authenticatedFetch.mockReset();
    readFileBlob.mockReset();
    URL.createObjectURL = vi.fn(() => `blob:${++urls}`);
    URL.revokeObjectURL = vi.fn((url: string) => { revoked.push(url); });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('swaps in the new image without a loading flash when the ETag changes', async () => {
    authenticatedFetch.mockResolvedValueOnce(image('W/"1-1"')).mockResolvedValueOnce(image('W/"2-2"'));
    readFileBlob.mockResolvedValueOnce(new Response(null, { status: 304 })).mockResolvedValueOnce(image('W/"2-2"'));
    renderPreview();
    await flush();
    expect(screen.getByRole('img').getAttribute('src')).toBe('blob:1');
    await poll();
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
    await poll();
    expect(screen.queryByText('loading')).toBeNull();
    await flush();
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('img').getAttribute('src')).toBe('blob:2');
    expect(revoked).toEqual(['blob:1']);
  });

  it('never polls when the server sends no ETag', async () => {
    authenticatedFetch.mockResolvedValue(image());
    renderPreview();
    await flush();
    await poll();
    await poll();
    expect(readFileBlob).not.toHaveBeenCalled();
  });
});
