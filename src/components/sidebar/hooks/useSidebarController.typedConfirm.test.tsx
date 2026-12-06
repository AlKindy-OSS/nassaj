/**
 * B-1880 / ADR-241 D10 — every hard delete from the sidebar asks for the typed
 * phrase (from the server preview), sends it in the request, and explains each
 * refusal in plain words.
 */
import { act, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '../../../types/app';

const apiMocks = vi.hoisted(() => ({
  archivedProjects: vi.fn(),
  getArchivedSessions: vi.fn(),
  deleteSession: vi.fn(),
  deleteProject: vi.fn(),
  bulkProjects: vi.fn(),
  bulkSessions: vi.fn(),
  getSessionDeletePreview: vi.fn(),
  getProjectDeletePreview: vi.fn(),
}));

vi.mock('../../../utils/api', () => ({ api: apiMocks }));

const dialogMocks = vi.hoisted(() => ({
  confirmDialog: vi.fn<(options: unknown) => Promise<boolean>>(),
  alertDialog: vi.fn<(options: unknown) => Promise<void>>(),
  typedConfirmDialog: vi.fn<(options: unknown) => Promise<string | null>>(),
}));

vi.mock('../../../shared/dialogs/dialogService', () => dialogMocks);

const language = vi.hoisted(() => ({ current: 'en' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { get language() { return language.current; } } }),
}));

const { useSidebarController } = await import('./useSidebarController');

function response(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => body } as Response;
}

const failure = (code: string, status = 409) => response({ success: false, error: { code, message: code } }, status);
const preview = (confirmPhrase: string, sessions = 1) => response({
  success: true,
  data: { confirmPhrase, counts: { sessions, teamMessages: 0, peerMessages: 0, scheduled: 0 }, filesKept: true },
});

const t = ((key: string, fallback?: unknown, options?: { count?: number }) => {
  const opts = (typeof fallback === 'object' ? fallback : options) as { count?: number; ns?: string } | undefined;
  const ns = opts?.ns ? `${opts.ns}:` : '';
  return opts?.count === undefined ? `${ns}${key}` : `${ns}${key}:${opts.count}`;
}) as unknown as TFunction;

const alpha: Project = { projectId: 'alpha', displayName: 'Alpha', fullPath: '/w/alpha', sessions: [] };
const projects = [alpha];
const onRefresh = vi.fn();

function renderController() {
  const onSessionDelete = vi.fn();
  const onProjectDelete = vi.fn();
  const view = renderHook(() => useSidebarController({
    projects,
    selectedProject: null,
    selectedSession: null,
    isLoading: false,
    isMobile: false,
    t,
    onRefresh,
    onProjectSelect: vi.fn(),
    onSessionSelect: vi.fn(),
    onSessionDelete,
    onProjectDelete,
    setSidebarVisible: vi.fn(),
    sidebarVisible: true,
    bulkLifecycleActions: true,
  }));
  return { ...view, onSessionDelete, onProjectDelete };
}

async function hardDeleteSession(result: ReturnType<typeof renderController>['result']) {
  act(() => { result.current.showDeleteSessionConfirmation('alpha', 's1', 'One'); });
  await act(async () => { await result.current.confirmDeleteSession(true); });
}

async function hardDeleteProject(result: ReturnType<typeof renderController>['result']) {
  act(() => { result.current.requestProjectDelete(alpha); });
  await act(async () => { await result.current.confirmDeleteProject(true); });
}

async function bulkDelete(kind: 'sessions' | 'projects', ids: string[]) {
  const view = renderController();
  act(() => {
    view.result.current.enterBulkSelection(kind);
    view.result.current.selectVisibleBulkIds(ids);
  });
  let outcome: boolean | undefined;
  await act(async () => { outcome = await view.result.current.runBulkAction('delete_permanently'); });
  return { ...view, outcome };
}

const deleted = () => response({ success: true, data: { sessionId: 's1', action: 'deleted', deletedFromDisk: true } });

beforeEach(() => {
  vi.clearAllMocks();
  language.current = 'en';
  dialogMocks.alertDialog.mockResolvedValue(undefined);
  dialogMocks.confirmDialog.mockResolvedValue(false);
  dialogMocks.typedConfirmDialog.mockImplementation(async (options) => (options as { phrase: string }).phrase);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  apiMocks.archivedProjects.mockResolvedValue(response({ success: true, data: { projects: [] } }));
  apiMocks.getArchivedSessions.mockResolvedValue(response({ success: true, data: { sessions: [] } }));
  apiMocks.getSessionDeletePreview.mockResolvedValue(preview('One'));
  apiMocks.getProjectDeletePreview.mockImplementation(async (id: string) => preview(`name-${id}`, 4));
});

describe('single session hard delete', () => {
  it('asks for the preview phrase with its counts and sends what the user typed', async () => {
    dialogMocks.typedConfirmDialog.mockResolvedValue('  one ');
    apiMocks.deleteSession.mockResolvedValue(deleted());
    const { result, onSessionDelete } = renderController();
    await hardDeleteSession(result);

    expect(apiMocks.getSessionDeletePreview).toHaveBeenCalledWith('s1');
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      phrase: 'One', counts: { sessions: 1, teamMessages: 0, peerMessages: 0, scheduled: 0 },
    }));
    expect(apiMocks.deleteSession).toHaveBeenCalledWith('s1', true, '  one ');
    expect(onSessionDelete).toHaveBeenCalledWith('s1');
  });

  it('sends nothing when the typed confirmation is cancelled', async () => {
    dialogMocks.typedConfirmDialog.mockResolvedValue(null);
    const { result, onSessionDelete } = renderController();
    await hardDeleteSession(result);
    expect(apiMocks.deleteSession).not.toHaveBeenCalled();
    expect(onSessionDelete).not.toHaveBeenCalled();
  });

  it('archive needs no phrase and no preview', async () => {
    apiMocks.deleteSession.mockResolvedValue(response({ success: true, data: { action: 'archived' } }));
    const { result } = renderController();
    act(() => { result.current.showDeleteSessionConfirmation('alpha', 's1', 'One'); });
    await act(async () => { await result.current.confirmDeleteSession(false); });
    expect(apiMocks.getSessionDeletePreview).not.toHaveBeenCalled();
    expect(dialogMocks.typedConfirmDialog).not.toHaveBeenCalled();
    expect(apiMocks.deleteSession).toHaveBeenCalledWith('s1', false);
  });

  it('explains a refused preview and opens no typed dialog', async () => {
    apiMocks.getSessionDeletePreview.mockResolvedValue(failure('DELETION_UNAVAILABLE', 503));
    const { result } = renderController();
    await hardDeleteSession(result);
    expect(dialogMocks.typedConfirmDialog).not.toHaveBeenCalled();
    expect(apiMocks.deleteSession).not.toHaveBeenCalled();
    expect(dialogMocks.alertDialog).toHaveBeenCalledWith('common:hardDelete.errors.DELETION_UNAVAILABLE');
  });

  it.each([
    'SESSION_BUSY', 'DELETE_CONFIRM_MISMATCH', 'DELETION_UNAVAILABLE', 'HARD_DELETE_REQUIRES_TRANSCRIPT',
  ])('maps %s to its own message', async (code) => {
    apiMocks.deleteSession.mockResolvedValue(failure(code, code === 'HARD_DELETE_REQUIRES_TRANSCRIPT' ? 400 : 409));
    const { result, onSessionDelete } = renderController();
    await hardDeleteSession(result);
    expect(onSessionDelete).not.toHaveBeenCalled();
    expect(dialogMocks.alertDialog).toHaveBeenCalledWith(`common:hardDelete.errors.${code}`);
  });

  it('offers a retry on OPENCODE_DELETE_RETRY and resends the same phrase', async () => {
    dialogMocks.confirmDialog.mockResolvedValue(true);
    apiMocks.deleteSession.mockResolvedValueOnce(failure('OPENCODE_DELETE_RETRY')).mockResolvedValueOnce(deleted());
    const { result, onSessionDelete } = renderController();
    await hardDeleteSession(result);
    expect(dialogMocks.confirmDialog).toHaveBeenCalledWith('common:hardDelete.errors.OPENCODE_DELETE_RETRY');
    expect(apiMocks.deleteSession).toHaveBeenCalledTimes(2);
    expect(apiMocks.deleteSession).toHaveBeenLastCalledWith('s1', true, 'One');
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledOnce();
    expect(onSessionDelete).toHaveBeenCalledOnce();
  });
});

describe('single project hard delete', () => {
  it('asks for the project phrase and sends it', async () => {
    apiMocks.deleteProject.mockResolvedValue(response({ success: true }));
    const { result, onProjectDelete } = renderController();
    await hardDeleteProject(result);
    expect(apiMocks.getProjectDeletePreview).toHaveBeenCalledWith('alpha');
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ phrase: 'name-alpha' }));
    expect(apiMocks.deleteProject).toHaveBeenCalledWith('alpha', true, 'name-alpha');
    expect(onProjectDelete).toHaveBeenCalledWith('alpha');
  });

  it('cancelling leaves the project untouched', async () => {
    dialogMocks.typedConfirmDialog.mockResolvedValue(null);
    const { result, onProjectDelete } = renderController();
    await hardDeleteProject(result);
    expect(apiMocks.deleteProject).not.toHaveBeenCalled();
    expect(onProjectDelete).not.toHaveBeenCalled();
    expect(result.current.deletingProjects.size).toBe(0);
  });

  it('explains SESSION_BUSY for a project with a running conversation', async () => {
    apiMocks.deleteProject.mockResolvedValue(failure('SESSION_BUSY'));
    const { result } = renderController();
    await hardDeleteProject(result);
    expect(dialogMocks.alertDialog).toHaveBeenCalledWith('common:hardDelete.errors.SESSION_BUSY');
  });
});

describe('bulk hard delete', () => {
  it('sessions: asks for the count phrase in English and sends it', async () => {
    apiMocks.bulkSessions.mockResolvedValue(response({ success: true, data: { results: [] } }));
    await bulkDelete('sessions', ['s1', 's2', 's3']);
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      phrase: 'delete 3 conversations', counts: expect.objectContaining({ sessions: 3 }),
    }));
    expect(apiMocks.bulkSessions).toHaveBeenCalledWith(['s1', 's2', 's3'], 'delete_permanently', 'delete 3 conversations');
  });

  it('sessions: uses the Arabic phrase in an Arabic UI', async () => {
    language.current = 'ar';
    apiMocks.bulkSessions.mockResolvedValue(response({ success: true, data: { results: [] } }));
    await bulkDelete('sessions', ['s1', 's2']);
    expect(apiMocks.bulkSessions).toHaveBeenCalledWith(['s1', 's2'], 'delete_permanently', 'احذف 2 محادثة');
  });

  it('sessions: a cancelled phrase sends nothing and keeps the selection', async () => {
    dialogMocks.typedConfirmDialog.mockResolvedValue(null);
    const { outcome, result } = await bulkDelete('sessions', ['s1', 's2']);
    expect(outcome).toBe(false);
    expect(apiMocks.bulkSessions).not.toHaveBeenCalled();
    expect(result.current.bulkSelectedIds).toEqual(new Set(['s1', 's2']));
  });

  it('sessions: a whole-request mismatch is explained', async () => {
    apiMocks.bulkSessions.mockResolvedValue(failure('DELETE_CONFIRM_MISMATCH'));
    const { outcome } = await bulkDelete('sessions', ['s1']);
    expect(outcome).toBe(false);
    expect(dialogMocks.alertDialog).toHaveBeenCalledWith('common:hardDelete.errors.DELETE_CONFIRM_MISMATCH');
  });

  it('projects: asks for each project name and sends one phrase per project', async () => {
    apiMocks.bulkProjects.mockResolvedValue(response({ success: true, data: { results: [] } }));
    await bulkDelete('projects', ['alpha', 'beta']);
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledTimes(2);
    expect(dialogMocks.typedConfirmDialog).toHaveBeenNthCalledWith(1, expect.objectContaining({ phrase: 'name-alpha' }));
    expect(dialogMocks.typedConfirmDialog).toHaveBeenNthCalledWith(2, expect.objectContaining({ phrase: 'name-beta' }));
    expect(apiMocks.bulkProjects).toHaveBeenCalledWith(
      ['alpha', 'beta'], 'delete_permanently', { alpha: 'name-alpha', beta: 'name-beta' },
    );
  });

  it('projects: cancelling one name cancels the whole batch', async () => {
    dialogMocks.typedConfirmDialog.mockResolvedValueOnce('name-alpha').mockResolvedValueOnce(null);
    const { outcome } = await bulkDelete('projects', ['alpha', 'beta']);
    expect(outcome).toBe(false);
    expect(apiMocks.bulkProjects).not.toHaveBeenCalled();
  });

  it('archive needs no phrase', async () => {
    apiMocks.bulkSessions.mockResolvedValue(response({ success: true, data: { results: [] } }));
    const view = renderController();
    act(() => {
      view.result.current.enterBulkSelection('sessions');
      view.result.current.selectVisibleBulkIds(['s1']);
    });
    await act(async () => { await view.result.current.runBulkAction('archive'); });
    expect(dialogMocks.typedConfirmDialog).not.toHaveBeenCalled();
    expect(apiMocks.bulkSessions).toHaveBeenCalledWith(['s1'], 'archive');
  });
});
