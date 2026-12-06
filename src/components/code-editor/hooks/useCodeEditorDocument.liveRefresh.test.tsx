/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * Live refresh of a text file: a change on disk reloads a clean buffer silently
 * (no loading state) and never overwrites unsaved edits.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readFile = vi.fn();
const saveFile = vi.fn();
const readFileBlob = vi.fn();
vi.mock('../../../utils/api', () => ({
  api: {
    readFile: (...a: unknown[]) => readFile(...a),
    saveFile: (...a: unknown[]) => saveFile(...a),
    readFileBlob: (...a: unknown[]) => readFileBlob(...a),
  },
}));

import { useCodeEditorDocument } from './useCodeEditorDocument';
import { FILE_CHANGE_POLL_MS } from './useFileChangeRevision';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const etagged = (etag: string) => new Response('x', { status: 200, headers: { ETag: etag } });
const textFile = { name: 'notes.md', path: '/p/notes.md', projectId: 'proj-1' };
const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
const poll = () => act(() => vi.advanceTimersByTimeAsync(FILE_CHANGE_POLL_MS));

describe('useCodeEditorDocument live refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    readFile.mockReset();
    saveFile.mockReset();
    readFileBlob.mockReset();
    const etags = ['W/"1-1"', 'W/"2-2"'];
    readFileBlob.mockImplementation(async () => (
      etags.length ? etagged(etags.shift() as string) : new Response(null, { status: 304 })
    ));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reloads a clean buffer silently when the file changes on disk', async () => {
    readFile.mockResolvedValueOnce(json({ content: 'v1' })).mockResolvedValueOnce(json({ content: 'v2' }));
    const { result } = renderHook(() => useCodeEditorDocument({ file: textFile as never }));
    await flush();
    await flush();
    expect(result.current.content).toBe('v1');
    expect(readFileBlob).toHaveBeenCalledTimes(1);
    const loadingSeen: boolean[] = [];
    await poll();
    loadingSeen.push(result.current.loading);
    await flush();
    expect(result.current.content).toBe('v2');
    expect(result.current.isDirty).toBe(false);
    expect(loadingSeen).toEqual([false]);
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it('never overwrites unsaved edits', async () => {
    readFile.mockResolvedValue(json({ content: 'v1' }));
    const { result } = renderHook(() => useCodeEditorDocument({ file: textFile as never }));
    await flush();
    await flush();
    act(() => result.current.setContent('my edit'));
    await poll();
    await flush();
    expect(result.current.content).toBe('my edit');
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('does not watch binary or previewable files', async () => {
    renderHook(() => useCodeEditorDocument({ file: { ...textFile, name: 'a.png', path: '/p/a.png' } as never }));
    await flush();
    await poll();
    expect(readFileBlob).not.toHaveBeenCalled();
  });
});
