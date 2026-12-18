/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * B-1644: a failed load (e.g. 413 file_too_large from the JSON read route) must
 * never leave an editable buffer behind, so Ctrl+S cannot overwrite the real
 * file with an error placeholder.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readFile = vi.fn();
const saveFile = vi.fn();
vi.mock('../../../utils/api', () => ({
  api: {
    readFile: (...a: unknown[]) => readFile(...a),
    saveFile: (...a: unknown[]) => saveFile(...a),
  },
}));

import { useCodeEditorDocument } from './useCodeEditorDocument';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const bigFile = { name: 'big.log', path: '/p/big.log', projectId: 'proj-1' };

describe('useCodeEditorDocument after a failed load (B-1644)', () => {
  beforeEach(() => {
    readFile.mockReset();
    saveFile.mockReset();
    saveFile.mockResolvedValue(jsonResponse(200, { success: true }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a 413 file_too_large is reported read-only and save never writes', async () => {
    readFile.mockResolvedValue(jsonResponse(413, {
      error: 'This file is too large to open in the editor', code: 'file_too_large', maxBytes: 4194304,
    }));

    const { result } = renderHook(() => useCodeEditorDocument({ file: bigFile as never }));
    await waitFor(() => expect(readFile).toHaveBeenCalled());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.content).not.toContain('Error loading file');

    act(() => { result.current.setContent('typed after failure'); });
    let saved: boolean | undefined;
    await act(async () => { saved = await result.current.handleSave(); });
    expect(saveFile).not.toHaveBeenCalled();
    expect(saved).toBe(false);
    expect(result.current.loadError).toEqual({ kind: 'tooLarge', maxBytes: 4194304 });
  });

  it('any other load failure also blocks save', async () => {
    readFile.mockResolvedValue(jsonResponse(500, { error: 'boom' }));

    const { result } = renderHook(() => useCodeEditorDocument({ file: bigFile as never }));
    await waitFor(() => expect(readFile).toHaveBeenCalled());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.handleSave(); });
    expect(saveFile).not.toHaveBeenCalled();
    expect(result.current.loadError).toEqual({ kind: 'failed' });
    expect(result.current.content).toBe('');
  });

  it('a thrown network error blocks save too', async () => {
    readFile.mockRejectedValue(new TypeError('Failed to fetch'));

    const { result } = renderHook(() => useCodeEditorDocument({ file: bigFile as never }));
    await waitFor(() => expect(readFile).toHaveBeenCalled());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.handleSave(); });
    expect(saveFile).not.toHaveBeenCalled();
    expect(result.current.loadError).toEqual({ kind: 'failed' });
  });

  it('rejects a successful response without a text buffer', async () => {
    readFile.mockResolvedValue(jsonResponse(200, {}));
    const { result } = renderHook(() => useCodeEditorDocument({ file: bigFile }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.handleSave(); });
    expect(saveFile).not.toHaveBeenCalled();
    expect(result.current.loadError).toEqual({ kind: 'failed' });
  });

  it('invalidates old save callbacks immediately when switching projects', async () => {
    readFile.mockResolvedValueOnce(jsonResponse(200, { content: 'old buffer' }))
      .mockReturnValueOnce(new Promise(() => undefined));
    const { result, rerender } = renderHook((file) => useCodeEditorDocument({ file }), { initialProps: bigFile });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const oldSave = result.current.handleSave;
    rerender({ ...bigFile, projectId: 'proj-2' });
    await act(async () => { await oldSave(); });
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('a successful load still saves normally', async () => {
    readFile.mockResolvedValue(jsonResponse(200, { content: 'hello' }));

    const { result } = renderHook(() => useCodeEditorDocument({ file: bigFile as never }));
    await waitFor(() => expect(result.current.content).toBe('hello'));
    expect(result.current.loadError).toBeNull();

    await act(async () => { await result.current.handleSave(); });
    expect(saveFile).toHaveBeenCalledTimes(1);
  });
});
