import { renderHook, act } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { Project } from '../../../types/app';
import { useFileTreeOperations } from './useFileTreeOperations';

const mocks = vi.hoisted(() => ({ read: vi.fn(), generate: vi.fn(), copy: vi.fn(), toast: vi.fn(), remove: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../../utils/clipboard', () => ({ copyTextToClipboard: mocks.copy }));
vi.mock('../../../utils/api', () => ({ api: { deleteFile: mocks.remove } }));
vi.mock('../../../utils/secretFileConfirmation', () => ({
  requestWithSecretConfirmation: mocks.read, SECRET_FILE_ADMIN_ONLY: 'blocked', SECRET_FILE_DECLINED: 'declined',
  SECRET_FILE_ADMIN_ONLY_CODE: 'secret_file_admin_only',
}));
vi.mock('jszip', () => ({ default: class { file = vi.fn(); folder = vi.fn(); generateAsync = mocks.generate; } }));

const file = { name: 'a', path: '/a', type: 'file' as const };
const folder = { name: 'dir', path: '/dir', type: 'directory' as const };
const operations = () => renderHook(() => useFileTreeOperations({
  selectedProject: { projectId: 'p' } as Project, showToast: mocks.toast, onRefresh: vi.fn(),
})).result.current;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('URL', { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() });
  mocks.generate.mockResolvedValue(new Blob());
  mocks.read.mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('truthful file actions', () => {
  it('waits for clipboard confirmation and reports only failure on denial', async () => {
    const api = operations();
    vi.stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
    mocks.copy.mockResolvedValue(false);
    const copy = api.handleCopyPath(file);
    expect(mocks.toast).not.toHaveBeenCalled();
    await copy;
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('fileTree.toast.copyFailed', 'error');
  });
  it('warns if a directory has no descendants listed or a file was declined', async () => {
    mocks.read.mockResolvedValueOnce('declined');
    const api = operations();
    await act(() => api.handleDownload({ ...folder, children: [folder, file, { ...file, name: 'b' }] }));
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('fileTree.toast.partialArchive', 'error');
  });
  it('does not create a misleading empty archive for a pruned tree', async () => {
    const api = operations();
    await act(() => api.handleDownload({ ...folder, children: [{ ...file, protected: true }] }));
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith('fileTree.toast.noArchive', 'error');
  });
  it('reports starting the archive only when all listed entries succeed', async () => {
    const api = operations();
    await act(() => api.handleDownload({ ...folder, children: [file] }));
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('fileTree.toast.archiveStarted', 'success');
  });
  it('says who may delete a secrets file when the server refuses (B-2125)', async () => {
    mocks.remove.mockResolvedValue({ ok: false, json: async () => ({ error: 'x', code: 'secret_file_admin_only' }) });
    const { result } = renderHook(() => useFileTreeOperations({
      selectedProject: { projectId: 'p' } as Project, showToast: mocks.toast, onRefresh: vi.fn(),
    }));
    act(() => result.current.handleStartDelete(folder));
    await act(() => result.current.handleConfirmDelete());
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('secretFile.deleteAdminOnly', 'error');
  });
});
