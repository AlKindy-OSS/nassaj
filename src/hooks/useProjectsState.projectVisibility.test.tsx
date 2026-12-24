/**
 * T-2123 / ADR-233: a `project_visibility_changed` frame revokes access to
 * many projects at once. Each revoked id gets its local revoke event, then the
 * list is fetched ONCE (not once per project).
 */
// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { projectsApi } = vi.hoisted(() => ({ projectsApi: vi.fn() }));
vi.mock('../utils/api', () => ({
  api: {
    projects: (...args: unknown[]) => projectsApi(...args),
    // The route still names the revoked session for a render before navigate('/') lands.
    sessionContext: async () => new Response('{}', { status: 403 }),
  },
}));

import { useProjectsState } from './useProjectsState';

const okResponse = () => new Response(JSON.stringify([]), {
  status: 200,
  headers: { 'X-Nassaj-Snapshot-State': 'ready' },
});

beforeEach(() => {
  projectsApi.mockReset();
  projectsApi.mockImplementation(async () => okResponse());
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(() => cleanup());

describe('project_visibility_changed frame', () => {
  it('dispatches one revoke event per id and refetches the projects exactly once', async () => {
    const revoked: string[] = [];
    const changed: unknown[] = [];
    const onRevoked = (event: Event) => revoked.push((event as CustomEvent).detail.projectId);
    const onChanged = (event: Event) => changed.push((event as CustomEvent).detail);
    window.addEventListener('project:membership-revoked', onRevoked);
    window.addEventListener('project:visibility-changed', onChanged);

    const baseProps = {
      sessionId: undefined,
      navigate: vi.fn(),
      isMobile: false,
      activeSessions: new Set<string>(),
    };
    const { rerender } = renderHook(
      (props: { latestMessage: Record<string, unknown> | null }) =>
        useProjectsState({ ...baseProps, latestMessage: props.latestMessage } as never),
      { initialProps: { latestMessage: null as Record<string, unknown> | null } },
    );
    await waitFor(() => expect(projectsApi).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const callsBefore = projectsApi.mock.calls.length;

    rerender({
      latestMessage: {
        type: 'project_visibility_changed',
        mode: 'members',
        revokedProjectIds: ['p-1', 'p-2', 'p-3'],
      },
    });

    await waitFor(() => expect(projectsApi.mock.calls.length).toBe(callsBefore + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(projectsApi.mock.calls.length).toBe(callsBefore + 1);
    expect(revoked).toEqual(['p-1', 'p-2', 'p-3']);
    expect(changed).toEqual([{ mode: 'members' }]);

    window.removeEventListener('project:membership-revoked', onRevoked);
    window.removeEventListener('project:visibility-changed', onChanged);
  });

  describe('selected project loses access', () => {
    const selectedProject = {
      projectId: 'project-1',
      displayName: 'Nassaj',
      fullPath: '/workspace/nassaj',
      sessions: [{ id: 'session-1', summary: 'Conversation' }],
    };
    const listing = (projects: unknown[]) => async () => new Response(JSON.stringify(projects), {
      status: 200,
      headers: { 'X-Nassaj-Snapshot-State': 'ready' },
    });
    type Props = { latestMessage: Record<string, unknown> | null; sessionId?: string };

    /** Renders with project-1 open; `navigate('/')` drops the route's session like the router does. */
    async function renderSelected(initial: unknown[] = [selectedProject]) {
      projectsApi.mockImplementation(listing(initial));
      window.history.replaceState(null, '', '/session/session-1');
      const navigate = vi.fn();
      const hook = renderHook(
        (props: Props) =>
          useProjectsState({
            sessionId: props.sessionId,
            navigate,
            isMobile: false,
            activeSessions: new Set<string>(),
            latestMessage: props.latestMessage,
          } as never),
        { initialProps: { latestMessage: null, sessionId: 'session-1' } as Props },
      );
      await waitFor(() => expect(hook.result.current.selectedProject?.projectId).toBe('project-1'));
      navigate.mockClear();
      const send = async (latestMessage: Record<string, unknown>, listed: unknown[]) => {
        projectsApi.mockImplementation(listing(listed));
        hook.rerender({ latestMessage, sessionId: 'session-1' });
        await waitFor(() => expect(navigate).toHaveBeenCalled());
        hook.rerender({ latestMessage, sessionId: undefined });
      };
      return { ...hook, navigate, send };
    }

    it('clears the selection and goes home when a visibility switch revokes it', async () => {
      const { result, navigate, send } = await renderSelected();
      await send({ type: 'project_visibility_changed', mode: 'members', revokedProjectIds: ['p-9', 'project-1'] }, []);
      expect(navigate).toHaveBeenCalledWith('/');
      await waitFor(() => expect(result.current.selectedProject).toBeNull());
      expect(result.current.selectedSession).toBeNull();
    });

    it('clears the selection and goes home when its single membership is revoked', async () => {
      const { result, navigate, send } = await renderSelected();
      await send({ type: 'project_membership_revoked', projectId: 'project-1' }, []);
      expect(navigate).toHaveBeenCalledWith('/');
      await waitFor(() => expect(result.current.selectedProject).toBeNull());
    });

    it('keeps the project open but read-only when only writing is lost (T-2278)', async () => {
      const { result, navigate, rerender } = await renderSelected([{ ...selectedProject, canWrite: true }]);
      expect(result.current.selectedProject?.canWrite).toBe(true);
      projectsApi.mockImplementation(listing([{ ...selectedProject, canWrite: false }]));
      rerender({
        latestMessage: {
          type: 'project_membership_revoked', projectId: 'project-1', accessRevoked: false, writeRevoked: true,
        },
        sessionId: 'session-1',
      });
      await waitFor(() => expect(result.current.selectedProject?.canWrite).toBe(false));
      expect(navigate).not.toHaveBeenCalled();
    });

    it('lands home with no auto-selected project, no shell tab, and a named notice', async () => {
      localStorage.setItem('activeTab', 'shell');
      const other = { projectId: 'project-2', displayName: 'Other', fullPath: '/workspace/other', sessions: [] };
      projectsApi.mockImplementation(listing([selectedProject, other]));
      const { result, send } = await renderSelected([selectedProject, other]);
      expect(result.current.activeTab).toBe('shell');
      await send({ type: 'project_visibility_changed', mode: 'members', revokedProjectIds: ['project-1'] }, [other]);
      await waitFor(() => expect(result.current.projects.map((p: { projectId: string }) => p.projectId))
        .toEqual(['project-2']));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(result.current.selectedProject).toBeNull();
      expect(result.current.activeTab).toBe('chat');
      expect(result.current.revokedAccessNotice).toEqual({ names: ['Nassaj'] });
      result.current.dismissRevokedAccessNotice();
      await waitFor(() => expect(result.current.revokedAccessNotice).toBeNull());
    });

    it('names every revoked project that was in the list', async () => {
      const second = { projectId: 'project-3', displayName: 'Second', fullPath: '/workspace/second', sessions: [] };
      const { result, send } = await renderSelected([selectedProject, second]);
      await send({
        type: 'project_visibility_changed', mode: 'members', revokedProjectIds: ['project-1', 'project-3', 'p-9'],
      }, []);
      await waitFor(() => expect(result.current.revokedAccessNotice).toEqual({ names: ['Nassaj', 'Second'] }));
    });

    it('still auto-selects a single project on a normal first load', async () => {
      projectsApi.mockImplementation(listing([selectedProject]));
      const { result } = renderHook(() =>
        useProjectsState({
          sessionId: undefined,
          navigate: vi.fn(),
          isMobile: false,
          activeSessions: new Set<string>(),
          latestMessage: null,
        } as never));
      await waitFor(() => expect(result.current.selectedProject?.projectId).toBe('project-1'));
      expect(result.current.revokedAccessNotice).toBeNull();
    });

    it('keeps the selection when other projects are revoked', async () => {
      const { result, rerender, navigate } = await renderSelected();
      projectsApi.mockImplementation(listing([selectedProject]));
      rerender({
        latestMessage: { type: 'project_visibility_changed', mode: 'members', revokedProjectIds: ['p-9'] },
        sessionId: 'session-1',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(result.current.selectedProject?.projectId).toBe('project-1');
      expect(navigate).not.toHaveBeenCalledWith('/');
    });
  });
});
