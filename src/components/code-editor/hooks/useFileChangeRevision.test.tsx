/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * Live refresh: a conditional poll (If-None-Match) bumps the revision only when
 * the file's ETag changes, never polls a server that sends no ETag, pauses while
 * the tab is hidden and never overlaps requests.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readFileBlob = vi.fn();
vi.mock('../../../utils/api', () => ({
  api: { readFileBlob: (...args: unknown[]) => readFileBlob(...args) },
}));

import { FILE_CHANGE_POLL_MS, useFileChangeRevision } from './useFileChangeRevision';

const withEtag = (etag: string) => new Response('bytes', { status: 200, headers: { ETag: etag } });
const notModified = () => new Response(null, { status: 304 });
const args = { projectId: 'proj-1', filePath: '/p/a.xlsx', sessionId: null, enabled: true };

let visibility: DocumentVisibilityState = 'visible';
const setVisibility = (next: DocumentVisibilityState) => {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
};
const tick = () => act(() => vi.advanceTimersByTimeAsync(FILE_CHANGE_POLL_MS));

describe('useFileChangeRevision', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    readFileBlob.mockReset();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('bumps the revision once when the ETag changes and sends the known ETag', async () => {
    readFileBlob
      .mockResolvedValueOnce(notModified())
      .mockResolvedValueOnce(withEtag('W/"2-2"'))
      .mockResolvedValue(notModified());
    const { result } = renderHook(() => useFileChangeRevision({ ...args, knownEtag: 'W/"1-1"' }));
    await tick();
    expect(result.current).toBe(0);
    expect(readFileBlob).toHaveBeenLastCalledWith('proj-1', '/p/a.xlsx', expect.objectContaining({
      headers: { 'If-None-Match': 'W/"1-1"' },
    }));
    await tick();
    expect(result.current).toBe(1);
    await tick();
    expect(result.current).toBe(1);
    expect(readFileBlob).toHaveBeenLastCalledWith('proj-1', '/p/a.xlsx', expect.objectContaining({
      headers: { 'If-None-Match': 'W/"2-2"' },
    }));
  });

  it('learns the ETag first when none is known, without bumping', async () => {
    readFileBlob.mockResolvedValueOnce(withEtag('W/"1-1"')).mockResolvedValue(notModified());
    const { result } = renderHook(() => useFileChangeRevision(args));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(readFileBlob).toHaveBeenCalledTimes(1);
    await tick();
    expect(result.current).toBe(0);
    expect(readFileBlob).toHaveBeenLastCalledWith('proj-1', '/p/a.xlsx', expect.objectContaining({
      headers: { 'If-None-Match': 'W/"1-1"' },
    }));
  });

  it('stops for good when the server sends no ETag (old server)', async () => {
    readFileBlob.mockResolvedValue(new Response('bytes', { status: 200 }));
    renderHook(() => useFileChangeRevision(args));
    await act(() => vi.advanceTimersByTimeAsync(0));
    await tick();
    await tick();
    expect(readFileBlob).toHaveBeenCalledTimes(1);
  });

  it('keeps polling after a 404 or network error without bumping', async () => {
    readFileBlob
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValue(notModified());
    const { result } = renderHook(() => useFileChangeRevision({ ...args, knownEtag: 'W/"1-1"' }));
    await tick();
    await tick();
    await tick();
    expect(readFileBlob).toHaveBeenCalledTimes(3);
    expect(result.current).toBe(0);
  });

  it('pauses while hidden and checks at once on becoming visible', async () => {
    readFileBlob.mockResolvedValue(notModified());
    renderHook(() => useFileChangeRevision({ ...args, knownEtag: 'W/"1-1"' }));
    act(() => setVisibility('hidden'));
    await tick();
    await tick();
    expect(readFileBlob).not.toHaveBeenCalled();
    act(() => setVisibility('visible'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(readFileBlob).toHaveBeenCalledTimes(1);
  });

  it('never overlaps requests', async () => {
    let release: (value: Response) => void = () => {};
    readFileBlob.mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    renderHook(() => useFileChangeRevision({ ...args, knownEtag: 'W/"1-1"' }));
    await tick();
    act(() => setVisibility('hidden'));
    act(() => setVisibility('visible'));
    await tick();
    expect(readFileBlob).toHaveBeenCalledTimes(1);
    await act(async () => release(notModified()));
  });

  it('does not poll when disabled and stops on unmount', async () => {
    readFileBlob.mockResolvedValue(notModified());
    const { rerender, unmount } = renderHook((props: { enabled: boolean }) => (
      useFileChangeRevision({ ...args, enabled: props.enabled, knownEtag: 'W/"1-1"' })
    ), { initialProps: { enabled: false } });
    await tick();
    expect(readFileBlob).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await tick();
    expect(readFileBlob).toHaveBeenCalledTimes(1);
    unmount();
    await tick();
    expect(readFileBlob).toHaveBeenCalledTimes(1);
  });
});
