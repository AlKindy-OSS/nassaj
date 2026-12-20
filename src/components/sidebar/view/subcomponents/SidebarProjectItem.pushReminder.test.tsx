import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: { count?: number }) => (
    key === 'projects.pushReminder' ? `${options?.count} commits ready to push` : key
  ), i18n: { language: 'en', dir: () => 'ltr' } }),
}));
vi.mock('../../../../contexts/AuthContext', () => ({ useOptionalAuth: () => ({ isMultiUser: false, user: { id: 1, role: 'owner' } }) }));
vi.mock('../../../participants', () => ({ ProjectParticipantsSummary: () => null }));
vi.mock('../../../../utils/api', () => ({ authenticatedFetch }));

const SidebarProjectItem = (await import('./SidebarProjectItem')).default;
const t = ((key: string, options?: { count?: number; defaultValue?: string; version?: string }) =>
  key === 'projects.releaseReady' ? `Version ${options?.version} is ready for release` :
  key === 'projects.pushReminder' ? `${options?.count} commits ready to push` : (options?.defaultValue ?? key)) as unknown as TFunction;

let observers: Array<() => void> = [];
const originalIntersectionObserver = globalThis.IntersectionObserver;

class ProjectRowObserver {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe() { observers.push(() => this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)); }
  disconnect() {}
  unobserve() {}
  takeRecords() { return []; }
  root = null;
  rootMargin = '80px';
  thresholds = [0];
}

const project = {
  projectId: 'project-push-reminder', displayName: 'nassaj-dev', fullPath: '/workspace/nassaj-dev', sessionMeta: { total: 176 },
};

function projectItem() {
  return <SidebarProjectItem
    project={project} selectedProject={null} selectedSession={null} isExpanded={false} isDeleting={false}
    isStarred={false} isSessionStarred={() => false} onToggleStarSession={() => {}}
    editingProject={null} editingName="" sessions={[]} initialSessionsLoaded isLoadingMoreSessions={false}
    currentTime={new Date()} editingSession={null} editingSessionName="" onEditingNameChange={() => {}}
    onToggleProject={() => {}} onToggleStarProject={() => {}}
    onStartEditingProject={() => {}} onCancelEditingProject={() => {}} onSaveProjectName={() => {}}
    onDeleteProject={() => {}} onArchiveProject={() => {}} onSessionSelect={() => {}}
    onDeleteSession={() => {}} onLoadMoreSessions={() => {}} onNewSession={() => {}}
    onEditingSessionNameChange={() => {}} onStartEditingSession={() => {}} onCancelEditingSession={() => {}}
    onSaveEditingSession={() => {}} activeProjectTool={undefined} onOpenProjectTool={undefined}
    t={t}
  />;
}

afterEach(() => {
  cleanup();
  authenticatedFetch.mockReset();
  observers = [];
  globalThis.IntersectionObserver = originalIntersectionObserver;
});

describe('SidebarProjectItem — تذكير الدفْع', () => {
  it('يظهر عدد الالتزامات الجاهزة للدفع بعد دخول صف المشروع نطاق الرؤية', async () => {
    globalThis.IntersectionObserver = ProjectRowObserver as unknown as typeof IntersectionObserver;
    authenticatedFetch.mockResolvedValue({ ok: true, json: async () => ({ isRepositoryRoot: true, hasUpstream: true, ahead: 3 }) });
    const { rerender } = render(projectItem());

    observers.forEach((notify) => notify());
    await waitFor(() => expect(screen.getByRole('img', { name: '3 commits ready to push' })).toBeTruthy());
    expect(document.querySelector('[data-project-push-reminder]')?.textContent).toBe('');
    expect(authenticatedFetch).toHaveBeenCalledWith(
      '/api/git/remote-status?project=project-push-reminder', expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    rerender(projectItem());
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ isRepositoryRoot: true, hasUpstream: false, ahead: 3 }],
    [{ isRepositoryRoot: true, hasUpstream: true, ahead: 0 }],
    [{ isRepositoryRoot: true, hasUpstream: true, ahead: '3' }],
    [{ isRepositoryRoot: false, hasUpstream: true, ahead: 3 }],
    [{ hasUpstream: true, ahead: 3 }],
  ])('يخفي الشارة إن لم تستوفِ الاستجابة الشرط: %o', async (status) => {
    globalThis.IntersectionObserver = ProjectRowObserver as unknown as typeof IntersectionObserver;
    authenticatedFetch.mockResolvedValue({ ok: true, json: async () => status });
    render(projectItem());
    observers.forEach((notify) => notify());
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('img', { name: /commits ready to push/ })).toBeNull();
  });

  it('يعرض Tooltip بلمسٍ خفيف دون تفعيل توسيع الصفّ، وبتحويم الفأرة كذلك', async () => {
    globalThis.IntersectionObserver = ProjectRowObserver as unknown as typeof IntersectionObserver;
    authenticatedFetch.mockResolvedValue({ ok: true, json: async () => ({ isRepositoryRoot: true, hasUpstream: true, ahead: 3 }) });
    const onToggleProject = vi.fn();
    render(<SidebarProjectItem
      project={project} selectedProject={null} selectedSession={null} isExpanded={false} isDeleting={false}
      isStarred={false} isSessionStarred={() => false} onToggleStarSession={() => {}}
      editingProject={null} editingName="" sessions={[]} initialSessionsLoaded isLoadingMoreSessions={false}
      currentTime={new Date()} editingSession={null} editingSessionName="" onEditingNameChange={() => {}}
      onToggleProject={onToggleProject} onToggleStarProject={() => {}}
      onStartEditingProject={() => {}} onCancelEditingProject={() => {}} onSaveProjectName={() => {}}
      onDeleteProject={() => {}} onArchiveProject={() => {}} onSessionSelect={() => {}}
      onDeleteSession={() => {}} onLoadMoreSessions={() => {}} onNewSession={() => {}}
      onEditingSessionNameChange={() => {}} onStartEditingSession={() => {}} onCancelEditingSession={() => {}}
      onSaveEditingSession={() => {}} activeProjectTool={undefined} onOpenProjectTool={undefined}
      t={t}
    />);
    observers.forEach((notify) => notify());
    const badge = await screen.findByRole('img', { name: '3 commits ready to push' });
    expect(badge.getAttribute('title')).toBeNull();

    fireEvent.touchStart(badge, { touches: [{ clientX: 5, clientY: 5 }] });
    fireEvent.touchEnd(badge, { changedTouches: [{ clientX: 5, clientY: 5 }] });
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('3 commits ready to push'));
    expect(onToggleProject).not.toHaveBeenCalled();
  });

  it('يخفي الشارة عند فشل واجهة البرمجة', async () => {
    globalThis.IntersectionObserver = ProjectRowObserver as unknown as typeof IntersectionObserver;
    authenticatedFetch.mockRejectedValue(new Error('offline'));
    render(projectItem());
    observers.forEach((notify) => notify());
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('img', { name: /commits ready to push/ })).toBeNull();
  });
});

describe('Release readiness in the project list', () => {
  it('shows the eligible version beside the session count and explains it on focus', async () => {
    globalThis.IntersectionObserver = ProjectRowObserver as unknown as typeof IntersectionObserver;
    const status = { isRepositoryRoot: true, releaseReadyVersion: '2.4.0.3' };
    authenticatedFetch.mockResolvedValue({ ok: true, json: async () => status });
    render(projectItem());
    expect(screen.queryByText('2.4.0.3')).toBeNull();
    observers.forEach((notify) => notify());
    const label = 'Version 2.4.0.3 is ready for release';
    const badge = await screen.findByRole('img', { name: label });
    expect(screen.getByText('2.4.0.3').dir).toBe('ltr');
    expect(badge.parentElement?.previousElementSibling?.textContent).toContain('176');
    fireEvent.touchStart(badge, { touches: [{ clientX: 5, clientY: 5 }] });
    fireEvent.touchEnd(badge, { changedTouches: [{ clientX: 5, clientY: 5 }] });
    expect((await screen.findByRole('tooltip')).textContent).toBe(label);
    fireEvent.keyDown(badge.parentElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    fireEvent.focus(badge.parentElement!);
    expect((await screen.findByRole('tooltip')).textContent).toBe(label);
    authenticatedFetch.mockResolvedValue({ ok: false });
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByRole('img', { name: label })).toBeNull());
  });
});
