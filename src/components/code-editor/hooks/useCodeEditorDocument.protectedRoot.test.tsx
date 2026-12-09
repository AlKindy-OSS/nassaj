/**
 * RUNNER: vitest — jsdom.
 * ADR-244 (T-2162): a 403 PROJECT_ROOT_FORBIDDEN on open or save is reported
 * as "this folder is protected", never as a generic failure.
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

import { PROTECTED_ROOT_SAVE_ERROR, useCodeEditorDocument } from './useCodeEditorDocument';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const forbidden = (reason: string) => jsonResponse(403, {
  error: 'Project root is not allowed', code: 'PROJECT_ROOT_FORBIDDEN', reason, unlockable: false,
});
const file = { name: 'CLAUDE.md', path: '/core/CLAUDE.md', projectId: 'proj-1' };

describe('useCodeEditorDocument on a protected root (ADR-244)', () => {
  beforeEach(() => {
    readFile.mockReset();
    saveFile.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['secret', 'home'] as const)('reports a refused open as protectedRoot (%s) and never saves', async (reason) => {
    readFile.mockResolvedValue(forbidden(reason));
    const { result } = renderHook(() => useCodeEditorDocument({ file: file as never }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.loadError).toEqual({ kind: 'protectedRoot', reason });
    let saved: boolean | undefined;
    await act(async () => { saved = await result.current.handleSave(); });
    expect(saved).toBe(false);
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('reports a refused save with the protected-root marker, not the server text', async () => {
    readFile.mockResolvedValue(jsonResponse(200, { content: 'hello' }));
    saveFile.mockResolvedValue(forbidden('secret'));
    const { result } = renderHook(() => useCodeEditorDocument({ file: file as never }));
    await waitFor(() => expect(result.current.content).toBe('hello'));

    let saved: boolean | undefined;
    await act(async () => { saved = await result.current.handleSave(); });
    expect(saved).toBe(false);
    expect(result.current.saveError).toBe(PROTECTED_ROOT_SAVE_ERROR);
  });
});
