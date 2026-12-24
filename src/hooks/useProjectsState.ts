import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';

import { clearSessionOutcome } from '../stores/sessionCompletionStore';
import { pruneSurfacedContextsToProjects } from '../stores/surfacedSessionsStore';
import { api } from '../utils/api';
import type {
  AppSocketMessage,
  AppTab,
  LLMProvider,
  LoadingProgress,
  Project,
  ProjectSession,
  ProjectsUpdatedMessage,
} from '../types/app';
import type { SettingsDeepLink, SettingsMainTab } from '../components/settings/types/types';
import {
  clearSettingsDestination,
  readSettingsDestination,
  writeSettingsDestination,
} from '../components/settings/settingsUrl';
import { deleteDraft } from '../components/chat/drafts/draftStore';
import { cancelSessionReveal, requestSessionReveal } from '../components/sidebar/utils/sessionReveal';
import {
  SESSION_BUCKET_KEYS,
  SESSION_BUCKET_PROVIDERS,
  sessionBucketKey,
  type SessionBucketKey,
  type SessionBuckets,
} from '../../shared/sessionBuckets';
import { getSelectedProvider } from '../stores/selectedProviderStore';

import {
  addDeepLinkedRow,
  applyWindowRefresh,
  computeNextSessionOffset,
  getProjectSessions,
  isSessionListedInProjects,
  mergeExpandedSessionPages,
  mergeProjectSessionPage,
  readSessionBucket,
  wasSessionRemoved,
  type ProjectSessionsPage,
} from './projectSessionPaging';
import { createSessionWindowRefresher, type SessionWindowRefresher } from './sessionWindowRefresher';

export { isSessionListedInProjects };

type SessionDeepLinkContext = {
  projectId: string;
  provider: string;
  session: ProjectSession;
};

export type SessionDeepLinkResolution =
  | { status: 'idle'; sessionId: null }
  | { status: 'loading'; sessionId: string }
  | { status: 'unauthorized' | 'forbidden' | 'not_found'; sessionId: string }
  | { status: 'error'; sessionId: string; retryable: true };

type UseProjectsStateArgs = {
  sessionId?: string;
  navigate: NavigateFunction;
  latestMessage: AppSocketMessage | null;
  isMobile: boolean;
  activeSessions: Set<string>;
};

type FetchProjectsOptions = {
  showLoadingState?: boolean;
};

export type ProjectsSnapshotState = 'initializing' | 'ready' | 'stale' | 'error';

const PROJECTS_SNAPSHOT_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000] as const;

/** قراءة متسامحة مع الخادم القديم الذي لا يرسل رأس حالة اللقطة. */
export const readProjectsSnapshotState = (
  response: Pick<Response, 'headers'>,
): ProjectsSnapshotState | null => {
  const value = response.headers.get('X-Nassaj-Snapshot-State')?.trim().toLowerCase();
  return value === 'initializing' || value === 'ready' || value === 'stale' || value === 'error'
    ? value
    : null;
};

/** Backoff محدود السقف؛ محاولة واحدة فقط تكون مجدولة في كل لحظة. */
export const getProjectsSnapshotRetryDelay = (attempt: number): number =>
  PROJECTS_SNAPSHOT_RETRY_DELAYS_MS[
    Math.min(Math.max(0, Math.floor(attempt)), PROJECTS_SNAPSHOT_RETRY_DELAYS_MS.length - 1)
  ];

const serialize = (value: unknown) => JSON.stringify(value ?? null);

const projectsHaveChanges = (
  prevProjects: Project[],
  nextProjects: Project[],
  includeExternalSessions: boolean,
): boolean => {
  if (prevProjects.length !== nextProjects.length) {
    return true;
  }

  return nextProjects.some((nextProject, index) => {
    const prevProject = prevProjects[index];
    if (!prevProject) {
      return true;
    }

    const baseChanged =
      nextProject.projectId !== prevProject.projectId ||
      nextProject.displayName !== prevProject.displayName ||
      nextProject.fullPath !== prevProject.fullPath ||
      nextProject.dirExists !== prevProject.dirExists ||
      nextProject.metadataCheckedAt !== prevProject.metadataCheckedAt ||
      nextProject.linkUrl !== prevProject.linkUrl ||
      nextProject.logoUrl !== prevProject.logoUrl ||
      Boolean(nextProject.isStarred) !== Boolean(prevProject.isStarred) ||
      Boolean(nextProject.isMember) !== Boolean(prevProject.isMember) ||
      Boolean(nextProject.isOwner) !== Boolean(prevProject.isOwner) ||
      nextProject.canWrite !== prevProject.canWrite ||
      serialize(nextProject.sessionMeta) !== serialize(prevProject.sessionMeta) ||
      serialize(nextProject.sessions) !== serialize(prevProject.sessions);

    if (baseChanged) {
      return true;
    }

    if (!includeExternalSessions) {
      return false;
    }

    // `sessions` (claude) is already covered by `baseChanged` above; the rest of
    // the buckets are the "external sessions" this flag gates.
    return SESSION_BUCKET_KEYS.some(
      (key) =>
        key !== 'sessions' &&
        serialize(nextProject[key]) !== serialize(prevProject[key]),
    );
  });
};

/**
 * Carries a session's `starred` flag over from the previous payload when the
 * incoming one omits the key entirely, and returns null when nothing needed it.
 *
 * `undefined` ONLY — an explicit `false` is honoured, because that is how an
 * un-pin performed on another tab or device reaches this one (B-825).
 */
const preserveSessionStars = (
  incomingProject: Project,
  previousProject: Project,
): Partial<SessionBuckets<ProjectSession>> | null => {
  const previousStarBySessionId = new Map(
    getProjectSessions(previousProject).map((session) => [String(session.id), session.starred]),
  );

  const buckets: Partial<SessionBuckets<ProjectSession>> = {};
  let preservedAny = false;

  for (const key of SESSION_BUCKET_KEYS) {
    const sessions = readSessionBucket(incomingProject, key);
    buckets[key] = sessions.map((session) => {
      const previousStarred = previousStarBySessionId.get(String(session.id));
      if (session.starred !== undefined || previousStarred === undefined) {
        return session;
      }
      preservedAny = true;
      return { ...session, starred: previousStarred };
    });
  }

  return preservedAny ? buckets : null;
};

// Defense in depth for `projects_updated` broadcasts: when an incoming payload
// omits a per-user field, keep the value last delivered by the authenticated
// `GET /api/projects` fetch instead of silently dropping it. Project-level
// `isMember`/`isOwner` empty the sidebar's "My projects"/"Team" filters when
// lost; session-level `starred` empties the pin. This only covers version skew
// against a server that predates the per-recipient broadcast — the real fix for
// B-825 is that the server now builds one payload per recipient identity.
const preserveUserScopedFlags = (incomingProjects: Project[], previousProjects: Project[]): Project[] => {
  if (previousProjects.length === 0) {
    return incomingProjects;
  }

  const previousByProjectId = new Map(previousProjects.map((project) => [project.projectId, project]));

  return incomingProjects.map((project) => {
    const previousProject = previousByProjectId.get(project.projectId);
    if (!previousProject) {
      return project;
    }

    const preservedFlags: Partial<Pick<Project, 'isMember' | 'isOwner' | 'canWrite'>> = {};
    if (project.isMember === undefined && previousProject.isMember !== undefined) {
      preservedFlags.isMember = previousProject.isMember;
    }
    if (project.isOwner === undefined && previousProject.isOwner !== undefined) {
      preservedFlags.isOwner = previousProject.isOwner;
    }
    if (project.canWrite === undefined && previousProject.canWrite !== undefined) {
      preservedFlags.canWrite = previousProject.canWrite;
    }

    const preservedBuckets = preserveSessionStars(project, previousProject);
    if (Object.keys(preservedFlags).length === 0 && preservedBuckets === null) {
      return project;
    }

    return { ...project, ...preservedFlags, ...preservedBuckets };
  });
};

/**
 * Adds the one conversation resolved for a direct URL to its existing project.
 * The row is tagged deep-linked and `sessionMeta` is left alone, so it neither
 * shifts the next "load more" offset nor hides the button (B-1668).
 */
export const mergeDeepLinkedSession = (
  projects: Project[],
  context: SessionDeepLinkContext,
): Project[] => {
  if (!SESSION_BUCKET_PROVIDERS.includes(context.provider as LLMProvider)) {
    return projects;
  }

  const bucket = sessionBucketKey(context.provider as LLMProvider);
  return projects.map((project) =>
    project.projectId === context.projectId
      ? addDeepLinkedRow(project, bucket, context.session)
      : project,
  );
};

export const isUpdateAdditive = (
  currentProjects: Project[],
  updatedProjects: Project[],
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): boolean => {
  if (!selectedProject || !selectedSession) {
    return true;
  }

  const currentSelectedProject = currentProjects.find((project) => project.projectId === selectedProject.projectId);
  const updatedSelectedProject = updatedProjects.find((project) => project.projectId === selectedProject.projectId);

  if (!currentSelectedProject || !updatedSelectedProject) {
    return false;
  }

  const currentSelectedSession = getProjectSessions(currentSelectedProject).find(
    (session) => session.id === selectedSession.id,
  );
  const updatedSelectedSession = getProjectSessions(updatedSelectedProject).find(
    (session) => session.id === selectedSession.id,
  );

  // B-290: a BRAND-NEW conversation is absent from the current list by
  // definition — `session_created` mints the id, the URL effect selects it as a
  // placeholder, and it lands in `activeSessions` long before the watcher
  // indexes its JSONL. Treating that absence as "not additive" made the caller
  // drop every `projects_updated` broadcast for the whole run, and since the
  // session never entered the list, the next broadcast was dropped for the same
  // reason — the row only appeared after a full page refresh. Nothing is being
  // replaced here, so this IS the additive case.
  if (!currentSelectedSession) {
    return true;
  }

  if (!updatedSelectedSession) {
    return false;
  }

  return (
    currentSelectedSession.id === updatedSelectedSession.id &&
    currentSelectedSession.title === updatedSelectedSession.title &&
    currentSelectedSession.created_at === updatedSelectedSession.created_at &&
    currentSelectedSession.updated_at === updatedSelectedSession.updated_at
  );
};

const VALID_TABS: Set<string> = new Set(['chat', 'files', 'shell', 'git', 'preview']);

const isValidTab = (tab: string): tab is AppTab => {
  return VALID_TABS.has(tab);
};

const readPersistedTab = (): AppTab => {
  try {
    const stored = localStorage.getItem('activeTab');
    if (stored && isValidTab(stored)) {
      return stored as AppTab;
    }
  } catch {
    // localStorage unavailable
  }
  return 'chat';
};

/** Display names of projects the user just lost access to. */
export type RevokedAccessNotice = { names: string[] };

export function useProjectsState({
  sessionId,
  navigate,
  latestMessage,
  isMobile,
  activeSessions,
}: UseProjectsStateArgs) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [selectedSession, setSelectedSession] = useState<ProjectSession | null>(null);
  const [activeTab, setActiveTab] = useState<AppTab>(readPersistedTab);
  const [deepLinkResolution, setDeepLinkResolution] = useState<SessionDeepLinkResolution>({
    status: 'idle',
    sessionId: null,
  });
  const [deepLinkRetrySequence, setDeepLinkRetrySequence] = useState(0);
  /** Projects whose access was just revoked, named for the shell notice (ADR-233). */
  const [revokedAccessNotice, setRevokedAccessNotice] = useState<RevokedAccessNotice | null>(null);
  /** Set by an access revoke; holds off the single-project auto-select until the user picks one. */
  const suppressAutoSelectRef = useRef(false);

  // A sidebar refresh may have started before the close request completed, so
  // its response can still say `closed: false`. Keep that older snapshot from
  // overwriting the action the user has just seen. The marker is removed as
  // soon as a later server payload confirms the same value.
  const optimisticClosedBySessionRef = useRef(new Map<string, boolean>());

  /**
   * Reflect a close/reopen action in the authoritative UI selection immediately.
   *
   * The close endpoint persists the marker, but its `projects_updated` payload is
   * asynchronous.  The main header reads `selectedSession`, so waiting for that
   * payload left it displaying a stale snapshot until a page refresh.  Keep the
   * selected record in sync at the state owner instead of relying on a sibling
   * component event bridge.
   */
  const handleSelectedSessionClosedChange = useCallback((targetSessionId: string, closed: boolean) => {
    optimisticClosedBySessionRef.current.set(targetSessionId, closed);
    setSelectedSession((current) =>
      current?.id === targetSessionId ? { ...current, closed } : current,
    );
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem('activeTab', activeTab);
    } catch {
      // Silently ignore storage errors
    }
  }, [activeTab]);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isLoadingProjects, setIsLoadingProjects] = useState(true);
  const [loadingProgress, setLoadingProgress] = useState<LoadingProgress | null>(null);
  const [isInputFocused, setIsInputFocused] = useState(false);
  // Seed the settings surface from the address bar during the first render.
  // Waiting for the effect below left a direct shared settings URL rendering
  // the workspace first, and could lose the destination while the app booted.
  const [showSettings, setShowSettings] = useState(() => Boolean(readSettingsDestination()));
  const [settingsInitialTab, setSettingsInitialTab] = useState(
    () => readSettingsDestination()?.tab ?? 'agents',
  );
  const [settingsDeepLink, setSettingsDeepLink] = useState<SettingsDeepLink | undefined>(
    () => readSettingsDestination(),
  );
  const [externalMessageUpdate, setExternalMessageUpdate] = useState(0);
  const [projectsSnapshotSignal, setProjectsSnapshotSignal] = useState<{
    state: ProjectsSnapshotState | null;
    sequence: number;
  }>({ state: null, sequence: 0 });

  useEffect(() => {
    const syncSettingsFromLocation = () => {
      const destination = readSettingsDestination();
      if (destination) {
        setSettingsInitialTab(destination.tab);
        setSettingsDeepLink(destination);
        setShowSettings(true);
        return;
      }

      const params = new URLSearchParams(window.location.search);
      const oauthStatus = params.get('connectorOAuth');
      if (params.get('settings') === 'connectors'
        && ['linked', 'failed', 'unavailable'].includes(oauthStatus ?? '')) {
        setSettingsInitialTab('connectors');
        setSettingsDeepLink({ tab: 'connectors' });
        setShowSettings(true);
        return;
      }

      setSettingsDeepLink(undefined);
      setShowSettings(false);
    };

    syncSettingsFromLocation();
    window.addEventListener('popstate', syncSettingsFromLocation);
    return () => window.removeEventListener('popstate', syncSettingsFromLocation);
  }, []);
  /**
   * `newSessionTrigger` is an explicit, monotonic intent signal for user-driven
   * New Session actions.
   *
   * It exists because `handleNewSession` can be invoked while the app is already in
   * the same visible state (`selectedSession === null`, `activeTab === 'chat'`,
   * route already `/`). In that case, React/router updates are idempotent and no
   * downstream reset logic runs.
   *
   * Usage across the codebase:
   * 1) Produced here in `handleNewSession` via increment (always changes).
   * 2) Returned from this hook and threaded through:
   *    useProjectsState -> AppContent -> MainContent -> ChatInterface.
   * 3) Consumed in `useChatSessionState` as an effect dependency to forcibly clear
   *    chat-local state (`currentSessionId`, pending draft message, streaming flags,
   *    pending session storage keys, pagination/scroll artifacts).
   *
   * Keeping this signal dedicated avoids coupling resets to unrelated counters/events
   * (for example websocket/project refresh updates) that could cause accidental resets.
   */
  const [newSessionTrigger, setNewSessionTrigger] = useState(0);

  const loadingProgressTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHandledMessageRef = useRef<AppSocketMessage | null>(null);
  const resolvingDeepLinkSessionIdRef = useRef<string | null>(null);
  const resolvedDeepLinkSessionIdRef = useRef<string | null>(null);
  const deepLinkRequestSequenceRef = useRef(0);
  /**
   * Session route that an explicit New Session action is leaving.
   *
   * `navigate('/')` does not update the `sessionId` route prop in the same render
   * as the click. Route-synchronisation effects must not reselect this stale id
   * while React Router is committing the navigation.
   */
  const departingSessionIdRef = useRef<string | null>(null);
  const projectsSnapshotRetryAttemptRef = useRef(0);
  const projectsSnapshotStateRef = useRef<ProjectsSnapshotState | null>(null);

  // Captured once at mount from the URL that "Open in new tab → New Session" writes.
  // Cleared after first consumption so subsequent project-list re-renders are no-ops.
  const newSessionProjectParamRef = useRef<string | null>(
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('newSessionProject')
      : null,
  );

  // Latest committed list, for the window refresher's timers (B-1668).
  const projectsRef = useRef<Project[]>(projects);
  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  const windowRefresherRef = useRef<SessionWindowRefresher | null>(null);
  if (windowRefresherRef.current === null) {
    windowRefresherRef.current = createSessionWindowRefresher({
      getProjects: () => projectsRef.current,
      fetchPage: (projectId, request) => api.projectSessions(projectId, request),
      applyRefresh: (projectId, page, previous, next) => {
        setProjects((current) => current.map((project) =>
          project.projectId === projectId ? applyWindowRefresh(project, page) : project));
        setSelectedProject((current) =>
          current?.projectId === projectId ? applyWindowRefresh(current, page) : current);
        // B-290 for rows beyond page one: a selected conversation deleted
        // there leaves the selection, exactly as on a broadcast.
        setSelectedSession((current) =>
          current && wasSessionRemoved(previous, next, projectId, current.id) ? null : current);
      },
    });
  }
  const windowRefresher = windowRefresherRef.current;
  useEffect(() => () => windowRefresher.dispose(), [windowRefresher]);

  /** Every server merge invalidates in-flight refreshes, then re-arms them. */
  const noteServerMerge = useCallback((projectIds: string[], deeperProjectIds: string[]) => {
    windowRefresher.bumpGeneration(projectIds);
    windowRefresher.schedule(deeperProjectIds);
  }, [windowRefresher]);

  const fetchProjects = useCallback(async ({ showLoadingState = true }: FetchProjectsOptions = {}) => {
    try {
      if (showLoadingState) {
        setIsLoadingProjects(true);
      }
      const response = await api.projects();
      const snapshotState = readProjectsSnapshotState(response);
      projectsSnapshotStateRef.current = snapshotState;
      const projectData = (await response.json()) as Project[];

      // B-1431/T-1949: a full refetch (e.g. triggered by `project_membership_
      // revoked`, which carries no project list itself) is the other path a
      // project can leave the visible set through — prune here too, or a
      // revoked project's stale negative cache would only clear on the NEXT
      // `projects_updated` broadcast instead of on this refresh.
      pruneSurfacedContextsToProjects(new Set(projectData.map((project) => project.projectId)));

      // The updater below must stay pure, so the refresh schedule is read off
      // the committed list here (B-1668).
      noteServerMerge(
        projectData.map((project) => project.projectId),
        mergeExpandedSessionPages(projectsRef.current, projectData).deeperProjectIds,
      );
      setProjects((prevProjects) => {
        const mergedProjects = mergeExpandedSessionPages(prevProjects, projectData).projects;

        if (prevProjects.length === 0) {
          return mergedProjects;
        }

        return projectsHaveChanges(prevProjects, mergedProjects, true)
          ? mergedProjects
          : prevProjects;
      });
      // ADR-282: the open project follows a change of write access at once.
      setSelectedProject((current) => {
        const listed = projectData.find((project) => project.projectId === current?.projectId);
        return current && listed && listed.canWrite !== current.canWrite
          ? { ...current, canWrite: listed.canWrite }
          : current;
      });
      // sequence يضمن إعادة جدولة المحاولة التالية حتى إن بقيت الحالة stale.
      setProjectsSnapshotSignal((previous) => ({
        state: snapshotState,
        sequence: previous.sequence + 1,
      }));
    } catch (error) {
      console.error('Error fetching projects:', error);
      // عطل شبكة عابر أثناء انتظار اللقطة لا يوقف دورة الجاهزية نهائياً.
      const snapshotState = projectsSnapshotStateRef.current;
      if (
        snapshotState === 'initializing' ||
        snapshotState === 'stale' ||
        snapshotState === 'error'
      ) {
        setProjectsSnapshotSignal((previous) => ({
          state: snapshotState,
          sequence: previous.sequence + 1,
        }));
      }
    } finally {
      if (showLoadingState) {
        setIsLoadingProjects(false);
      }
    }
  }, [noteServerMerge]);

  const refreshProjectsSilently = useCallback(async () => {
    // Keep chat view stable while still syncing sidebar/session metadata in background.
    await fetchProjects({ showLoadingState: false });
  }, [fetchProjects]);

  const openSettings = useCallback((tab = 'tools', deepLink?: SettingsDeepLink) => {
    const normalizedTab: SettingsMainTab = tab === 'tools' ? 'agents' : tab as SettingsMainTab;
    const destination = deepLink ?? { tab: normalizedTab };
    setSettingsInitialTab(destination.tab);
    setSettingsDeepLink(destination);
    writeSettingsDestination(destination);
    setShowSettings(true);
  }, []);

  const closeSettings = useCallback(() => {
    clearSettingsDestination();
    setSettingsDeepLink(undefined);
    setShowSettings(false);
  }, []);

  useEffect(() => {
    void fetchProjects();
  }, [fetchProjects]);

  useEffect(() => {
    const snapshotState = projectsSnapshotSignal.state;
    if (
      snapshotState !== 'initializing' &&
      snapshotState !== 'stale' &&
      snapshotState !== 'error'
    ) {
      projectsSnapshotRetryAttemptRef.current = 0;
      return;
    }

    const attempt = projectsSnapshotRetryAttemptRef.current;
    const timeout = setTimeout(() => {
      projectsSnapshotRetryAttemptRef.current = attempt + 1;
      void fetchProjects({ showLoadingState: false });
    }, getProjectsSnapshotRetryDelay(attempt));

    return () => clearTimeout(timeout);
  }, [fetchProjects, projectsSnapshotSignal]);

  // Auto-select the project when there is only one, so the user lands on the new session page.
  // Not right after an access revoke: the member lands on the choose-a-project screen instead
  // of being dropped into the remaining project (and its persisted tool tab) unasked.
  useEffect(() => {
    if (selectedProject) {
      suppressAutoSelectRef.current = false;
      return;
    }
    if (suppressAutoSelectRef.current) {
      return;
    }
    if (!isLoadingProjects && projects.length === 1 && !sessionId) {
      setSelectedProject(projects[0]);
    }
  }, [isLoadingProjects, projects, selectedProject, sessionId]);

  // Restore new-session intent from the `?newSessionProject=<id>` param written
  // by SidebarProjectSessions's "Open in new tab" context menu item.
  // Mirrors handleNewSession (minus navigate('/') — we're already at root).
  useEffect(() => {
    const param = newSessionProjectParamRef.current;
    if (!param || isLoadingProjects || projects.length === 0 || sessionId) {
      return;
    }

    // Consume once — clear the ref before acting so re-renders are no-ops.
    newSessionProjectParamRef.current = null;

    const target = projects.find((p) => p.projectId === param);

    // Remove the param from the address bar without a React Router navigation
    // (the route is still '/'; query params are transparent to route matching).
    window.history.replaceState(null, '', window.location.pathname);

    if (!target) {
      // Project not found (renamed/deleted?): stay on home screen silently.
      return;
    }

    setSelectedProject(target);
    setSelectedSession(null);
    setActiveTab('chat');
    setNewSessionTrigger((previous) => previous + 1);
  }, [isLoadingProjects, projects, sessionId]);

  /**
   * Access to these projects was revoked (membership removed or an ADR-233
   * visibility switch). Same as a deleted project: drop them from the list
   * now and, if one is open, clear the selection and go home. Dropping them
   * first keeps the single-project auto-select from reopening a revoked one
   * before the refetch lands.
   */
  const dropRevokedProjects = useCallback(
    (revokedProjectIds: readonly string[]) => {
      if (revokedProjectIds.length === 0) {
        return;
      }
      const revoked = new Set(revokedProjectIds);
      // Names are read before removal: the notice must say which project went away.
      const lost = projectsRef.current.filter((project) => revoked.has(project.projectId));
      if (selectedProject && revoked.has(selectedProject.projectId)) {
        if (!lost.some((project) => project.projectId === selectedProject.projectId)) {
          lost.unshift(selectedProject);
        }
        setSelectedProject(null);
        setSelectedSession(null);
        // The open tool (e.g. Shell) must not carry over to another project.
        setActiveTab('chat');
        navigate('/');
      }
      if (lost.length > 0) {
        suppressAutoSelectRef.current = true;
        setRevokedAccessNotice({ names: lost.map((project) => project.displayName || project.fullPath) });
      }
      setProjects((prevProjects) => prevProjects.filter((project) => !revoked.has(project.projectId)));
    },
    [navigate, selectedProject],
  );

  const dismissRevokedAccessNotice = useCallback(() => setRevokedAccessNotice(null), []);

  useEffect(() => {
    if (!latestMessage) {
      return;
    }

    // `latestMessage` is event-like data. This effect also depends on local state
    // (`projects`, `selectedProject`, `selectedSession`) to compute derived updates.
    // Without this guard, handling one websocket message can update that local
    // state, retrigger the effect, and re-handle the same websocket message.
    if (lastHandledMessageRef.current === latestMessage) {
      return;
    }
    lastHandledMessageRef.current = latestMessage;

    if (latestMessage.type === 'loading_progress') {
      if (loadingProgressTimeoutRef.current) {
        clearTimeout(loadingProgressTimeoutRef.current);
        loadingProgressTimeoutRef.current = null;
      }

      setLoadingProgress(latestMessage as LoadingProgress);

      if (latestMessage.phase === 'complete') {
        loadingProgressTimeoutRef.current = setTimeout(() => {
          setLoadingProgress(null);
          loadingProgressTimeoutRef.current = null;
        }, 500);
      }

      return;
    }

    if (latestMessage.type === 'project_membership_revoked') {
      const projectId = typeof latestMessage.projectId === 'string' ? latestMessage.projectId : null;
      if (projectId && latestMessage.accessRevoked !== false) {
        window.dispatchEvent(new CustomEvent('project:membership-revoked', { detail: { projectId } }));
        dropRevokedProjects([projectId]);
      }
      void fetchProjects({ showLoadingState: false });
      return;
    }

    // ADR-233: one mode switch can revoke many projects at once. Each id gets
    // the same local revoke as a single-membership loss, then ONE list fetch.
    if (latestMessage.type === 'project_visibility_changed') {
      const revokedIds = Array.isArray(latestMessage.revokedProjectIds)
        ? latestMessage.revokedProjectIds.filter((id: unknown): id is string => typeof id === 'string')
        : [];
      for (const projectId of revokedIds) {
        window.dispatchEvent(new CustomEvent('project:membership-revoked', { detail: { projectId } }));
      }
      dropRevokedProjects(revokedIds);
      window.dispatchEvent(new CustomEvent('project:visibility-changed', { detail: { mode: latestMessage.mode } }));
      void fetchProjects({ showLoadingState: false });
      return;
    }

    if (latestMessage.type !== 'projects_updated') {
      return;
    }

    const projectsMessage = latestMessage as ProjectsUpdatedMessage;

    if (projectsMessage.updatedSessionId && selectedSession && selectedProject) {
      if (projectsMessage.updatedSessionId === selectedSession.id) {
        const isSessionActive = activeSessions.has(selectedSession.id);

        if (!isSessionActive) {
          setExternalMessageUpdate((prev) => prev + 1);
        }
      }
    }

    const hasActiveSession = Boolean(selectedSession && activeSessions.has(selectedSession.id));

    const incomingProjectsWithUserFlags = preserveUserScopedFlags(projectsMessage.projects, projects);
    const { projects: updatedProjects, deeperProjectIds } = mergeExpandedSessionPages(
      projects,
      incomingProjectsWithUserFlags,
    );

    if (
      hasActiveSession &&
      !isUpdateAdditive(projects, updatedProjects, selectedProject, selectedSession)
    ) {
      return;
    }

    noteServerMerge(updatedProjects.map((project) => project.projectId), deeperProjectIds);
    setProjects((previousProjects) =>
      projectsHaveChanges(previousProjects, updatedProjects, true) ? updatedProjects : previousProjects,
    );

    // B-1431/T-1949: a project that left the visible list (archived, access
    // revoked) must not keep surfacing cached rows or blocking a fresh lookup
    // under a live one via a stale negative-cache entry.
    pruneSurfacedContextsToProjects(new Set(updatedProjects.map((project) => project.projectId)));

    if (!selectedProject) {
      return;
    }

    const updatedSelectedProject = updatedProjects.find(
      (project) => project.projectId === selectedProject.projectId,
    );

    if (!updatedSelectedProject) {
      return;
    }

    if (serialize(updatedSelectedProject) !== serialize(selectedProject)) {
      setSelectedProject(updatedSelectedProject);
    }

    if (!selectedSession) {
      return;
    }

    const updatedSelectedSession = getProjectSessions(updatedSelectedProject).find(
      (session) => session.id === selectedSession.id,
    );

    if (!updatedSelectedSession) {
      // B-290: "absent from the payload" means DELETED only for a session that
      // was actually in the list before. A just-minted conversation is absent
      // until the watcher indexes its JSONL, and a broadcast triggered by some
      // other file can easily land inside that window — clearing the selection
      // there would drop the user out of the conversation they are streaming.
      if (wasSessionRemoved(projects, updatedProjects, selectedProject.projectId, selectedSession.id)) {
        setSelectedSession(null);
      }
    }
  }, [
    latestMessage,
    selectedProject,
    selectedSession,
    activeSessions,
    projects,
    fetchProjects,
    noteServerMerge,
    dropRevokedProjects,
  ]);

  useEffect(() => {
    if (
      departingSessionIdRef.current !== null &&
      sessionId !== departingSessionIdRef.current
    ) {
      departingSessionIdRef.current = null;
    }
  }, [sessionId]);

  /**
   * qa-critic round 1 (B-1469 follow-up): `handleProjectSelect`,
   * `handleNewSession` and `selectProjectForTool` already clear
   * `selectedSession` themselves before navigating away from a session (the
   * "leaving path") — this effect is for every OTHER way the URL's session id
   * can disappear, chiefly the browser's own Back/Forward buttons, which
   * change `location` directly with no app handler in between. Without this,
   * going back from `/session/X` to `/` (or `/scheduled`) left `selectedSession`
   * still pointing at X: the URL said "no session" but the chat view kept
   * showing X's history and would have routed the next message to it.
   */
  useEffect(() => {
    if (sessionId) return;
    setSelectedSession((current) => (current ? null : current));
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) {
      resolvingDeepLinkSessionIdRef.current = null;
      resolvedDeepLinkSessionIdRef.current = null;
      setDeepLinkResolution({ status: 'idle', sessionId: null });
      return;
    }

    if (projects.length === 0 || selectedSession?.id === sessionId) {
      if (selectedSession?.id === sessionId) {
        setDeepLinkResolution({ status: 'idle', sessionId: null });
      }
      return;
    }

    if (departingSessionIdRef.current === sessionId) {
      return;
    }

    const isAlreadyListed = projects.some((project) =>
      getProjectSessions(project).some((session) => session.id === sessionId),
    );
    if (isAlreadyListed) {
      setDeepLinkResolution({ status: 'idle', sessionId: null });
      return;
    }
    if (resolvedDeepLinkSessionIdRef.current === sessionId || resolvingDeepLinkSessionIdRef.current === sessionId) {
      return;
    }

    resolvingDeepLinkSessionIdRef.current = sessionId;
    const requestSequence = ++deepLinkRequestSequenceRef.current;
    const controller = new AbortController();
    let definitiveResult = false;
    setDeepLinkResolution({ status: 'loading', sessionId });

    void api.sessionContext(sessionId, { signal: controller.signal })
      .then(async (response) => {
        if (requestSequence !== deepLinkRequestSequenceRef.current || controller.signal.aborted) {
          return null;
        }
        if (response.status === 401) {
          definitiveResult = true;
          setDeepLinkResolution({ status: 'unauthorized', sessionId });
          return null;
        }
        if (response.status === 403) {
          definitiveResult = true;
          setDeepLinkResolution({ status: 'forbidden', sessionId });
          return null;
        }
        if (response.status === 404) {
          definitiveResult = true;
          setDeepLinkResolution({ status: 'not_found', sessionId });
          return null;
        }
        if (!response.ok) {
          setDeepLinkResolution({ status: 'error', sessionId, retryable: true });
          return null;
        }
        return response.json() as Promise<SessionDeepLinkContext>;
      })
      .then((context) => {
        if (
          requestSequence !== deepLinkRequestSequenceRef.current ||
          controller.signal.aborted ||
          !context ||
          departingSessionIdRef.current === sessionId
        ) {
          return;
        }

        const targetProject = projects.find((project) => project.projectId === context.projectId);
        if (!targetProject || !SESSION_BUCKET_PROVIDERS.includes(context.provider as LLMProvider)) {
          setDeepLinkResolution({ status: 'error', sessionId, retryable: true });
          return;
        }

        const provider = context.provider as LLMProvider;
        const selected = { ...context.session, __provider: provider, __projectId: context.projectId };
        const mergedProjects = mergeDeepLinkedSession(projects, context);
        setProjects(mergedProjects);
        setSelectedProject(mergedProjects.find((project) => project.projectId === context.projectId) ?? targetProject);
        requestSessionReveal(sessionId);
        setSelectedSession(selected);
        definitiveResult = true;
        setDeepLinkResolution({ status: 'idle', sessionId: null });
      })
      .catch((error) => {
        if (
          requestSequence !== deepLinkRequestSequenceRef.current ||
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === 'AbortError')
        ) {
          return;
        }
        console.error('Error resolving session deep link:', error);
        setDeepLinkResolution({ status: 'error', sessionId, retryable: true });
      })
      .finally(() => {
        if (
          requestSequence === deepLinkRequestSequenceRef.current &&
          resolvingDeepLinkSessionIdRef.current === sessionId
        ) {
          resolvingDeepLinkSessionIdRef.current = null;
        }
        // Only a successful lookup or a definitive access/not-found response is
        // resolved. Network/5xx failures and cancelled stale requests stay
        // retryable and must never fence off a later attempt.
        if (
          definitiveResult &&
          requestSequence === deepLinkRequestSequenceRef.current &&
          !controller.signal.aborted &&
          departingSessionIdRef.current !== sessionId
        ) {
          resolvedDeepLinkSessionIdRef.current = sessionId;
        }
      });

    return () => {
      controller.abort();
      if (resolvingDeepLinkSessionIdRef.current === sessionId) {
        resolvingDeepLinkSessionIdRef.current = null;
      }
    };
  }, [deepLinkRetrySequence, projects, selectedSession?.id, sessionId]);

  const retryDeepLinkResolution = useCallback(() => {
    if (!sessionId) return;
    resolvedDeepLinkSessionIdRef.current = null;
    resolvingDeepLinkSessionIdRef.current = null;
    setDeepLinkRetrySequence((sequence) => sequence + 1);
  }, [sessionId]);

  useEffect(() => {
    return () => {
      if (loadingProgressTimeoutRef.current) {
        clearTimeout(loadingProgressTimeoutRef.current);
        loadingProgressTimeoutRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!sessionId || projects.length === 0) {
      return;
    }

    if (departingSessionIdRef.current === sessionId) {
      return;
    }

    // Project membership is resolved through `projectId` after the migration.
    // Buckets are scanned in provider order (shared/sessionBuckets.ts) rather
    // than as six copy-pasted blocks; the copies were what left hermes/kimi/glm
    // sessions unopenable from a URL even once they reached the payload (B-598).
    for (const project of projects) {
      for (const provider of SESSION_BUCKET_PROVIDERS) {
        const session = readSessionBucket(project, sessionBucketKey(provider))
          .find((candidate) => candidate.id === sessionId);
        if (!session) {
          continue;
        }

        if (selectedProject?.projectId !== project.projectId) {
          setSelectedProject(project);
        }
        if (selectedSession?.id !== sessionId || selectedSession.__provider !== provider) {
          // The URL chose this row (deep link, Back/Forward): reveal it once
          // in the sidebar. A click selects before the route moves, so it
          // never reaches this branch (B-1668).
          if (selectedSession?.id !== sessionId) requestSessionReveal(sessionId);
          setSelectedSession({ ...session, __provider: provider });
        }
        return;
      }
    }

    // Session id is in the URL but not yet present on any project payload (common
    // right after `session_created` + navigate, before the next projects refresh).
    // Without a `selectedSession`, chat state clears `currentSessionId` and the
    // UI stops reading the session store even though messages stream under this id.
    if (selectedSession?.id === sessionId) {
      return;
    }

    if (!selectedProject) {
      return;
    }

    // The first message went to the new chat's live provider (the server
    // default or this chat's own pick, T-2236), mirrored by the chat hook.
    const normalizedProvider = getSelectedProvider() as LLMProvider;

    setSelectedSession({
      id: sessionId,
      __provider: normalizedProvider,
      __projectId: selectedProject.projectId,
      summary: '',
    });
  }, [sessionId, projects, selectedProject, selectedSession?.id, selectedSession?.__provider]);

  const handleProjectSelect = useCallback(
    (project: Project) => {
      departingSessionIdRef.current = sessionId ?? null;
      setSelectedProject(project);
      setSelectedSession(null);
      navigate('/');

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [isMobile, navigate, sessionId],
  );

  /** Selects a project resolved from a project-tool URL without a second navigation. */
  const selectProjectForTool = useCallback(
    (project: Project) => {
      departingSessionIdRef.current = sessionId ?? null;
      setSelectedProject(project);
      setSelectedSession(null);
      if (isMobile) setSidebarOpen(false);
    },
    [isMobile, sessionId],
  );

  /**
   * Opens a conversation with exactly ONE history entry (B-1668 item 4).
   *
   * The sidebar used to call `handleProjectSelect` first, which pushed `/`
   * before this pushed `/session/:id` — so Back after a switch landed on an
   * empty home screen. The owning project is selected here without navigating:
   * `ownerProject` when the caller holds it (an archived project is not in
   * `projects`), else the listed project matching `session.__projectId`.
   */
  const handleSessionSelect = useCallback(
    (session: ProjectSession, ownerProject?: Project) => {
      const owner = ownerProject
        ?? projectsRef.current.find((project) => project.projectId === session.__projectId);
      if (owner) {
        setSelectedProject((current) => (current?.projectId === owner.projectId ? current : owner));
      }
      // The URL still names the previous conversation until the router commits;
      // keep the URL-sync effects from reselecting it in between.
      if (sessionId && sessionId !== session.id) {
        departingSessionIdRef.current = sessionId;
      }
      cancelSessionReveal();
      setSelectedSession(session);

      setActiveTab('chat');

      if (isMobile) setSidebarOpen(false);

      navigate(`/session/${session.id}`);
    },
    [isMobile, navigate, sessionId],
  );

  const handleNewSession = useCallback(
    (project: Project) => {
      departingSessionIdRef.current = sessionId ?? null;
      setSelectedProject(project);
      setSelectedSession(null);
      setActiveTab('chat');
      setNewSessionTrigger((previous) => previous + 1);
      navigate('/');

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [isMobile, navigate, sessionId],
  );

  const handleSessionDelete = useCallback(
    (sessionIdToDelete: string) => {
      /**
       * B-544 — حالةُ جلسةٍ حُذفت تُحذف معها.
       *
       * إطفاءُ المؤشّر معلّقٌ على **فتح** المحادثة، ومحادثةٌ حُذفت لا صفَّ لها
       * يُفتح — فتبقى علامتُها على عنوان التبويب أبداً بلا سبيل إلى إزالتها.
       */
      clearSessionOutcome(sessionIdToDelete);
      // T-2206: its unsent composer draft goes with it.
      deleteDraft(sessionIdToDelete);

      if (selectedSession?.id === sessionIdToDelete) {
        setSelectedSession(null);
        navigate('/');
      }

      setProjects((prevProjects) =>
        prevProjects.map((project) => {
          const remainingByKey = new Map<SessionBucketKey, ProjectSession[]>();
          let removedFromProject = false;

          for (const key of SESSION_BUCKET_KEYS) {
            const bucket = readSessionBucket(project, key);
            const remaining = bucket.filter((session) => session.id !== sessionIdToDelete);
            remainingByKey.set(key, remaining);
            if (remaining.length !== bucket.length) {
              removedFromProject = true;
            }
          }

          if (!removedFromProject) {
            return project;
          }

          const updatedProject: Project = { ...project };
          for (const [key, remaining] of remainingByKey) {
            updatedProject[key] = remaining;
          }

          // `hasMore` stays the server's word: removing a loaded row does not
          // change what lies beyond it, and the next offset shrinks with it.
          updatedProject.sessionMeta = {
            ...project.sessionMeta,
            total: Math.max(0, Number(project.sessionMeta?.total ?? 0) - 1),
          };

          return updatedProject;
        }),
      );
    },
    [navigate, selectedSession?.id],
  );

  const handleSidebarRefresh = useCallback(async () => {
    try {
      const response = await api.projects();
      const snapshotState = readProjectsSnapshotState(response);
      projectsSnapshotStateRef.current = snapshotState;
      const freshProjects = (await response.json()) as Project[];
      const { projects: mergedProjects, deeperProjectIds } = mergeExpandedSessionPages(projects, freshProjects);

      noteServerMerge(freshProjects.map((project) => project.projectId), deeperProjectIds);
      setProjects((prevProjects) =>
        projectsHaveChanges(prevProjects, mergedProjects, true) ? mergedProjects : prevProjects,
      );
      setProjectsSnapshotSignal((previous) => ({
        state: snapshotState,
        sequence: previous.sequence + 1,
      }));

      if (!selectedProject) {
        return;
      }

      const refreshedProject = mergedProjects.find((project) => project.projectId === selectedProject.projectId);
      if (!refreshedProject) {
        return;
      }

      if (serialize(refreshedProject) !== serialize(selectedProject)) {
        setSelectedProject(refreshedProject);
      }

      setSelectedSession((current) => {
        if (!current) return current;

        const refreshedSession = getProjectSessions(refreshedProject).find(
          (session) => session.id === current.id,
        );
        if (!refreshedSession) return current;

        // Keep provider metadata stable when refreshed payload doesn't include __provider.
        let normalizedRefreshedSession =
          refreshedSession.__provider || !current.__provider
            ? refreshedSession
            : { ...refreshedSession, __provider: current.__provider };

        const optimisticClosed = optimisticClosedBySessionRef.current.get(current.id);
        if (optimisticClosed !== undefined) {
          if (normalizedRefreshedSession.closed === optimisticClosed) {
            // The server has caught up; future refreshes are authoritative again.
            optimisticClosedBySessionRef.current.delete(current.id);
          } else {
            normalizedRefreshedSession = { ...normalizedRefreshedSession, closed: optimisticClosed };
          }
        }

        return serialize(normalizedRefreshedSession) === serialize(current)
          ? current
          : normalizedRefreshedSession;
      });
    } catch (error) {
      console.error('Error refreshing sidebar:', error);
    }
  }, [noteServerMerge, projects, selectedProject]);

  const loadMoreProjectSessions = useCallback(async (projectId: string) => {
    const project = projects.find((candidate) => candidate.projectId === projectId);
    if (!project) {
      return;
    }

    if (project.sessionMeta?.hasMore === false) {
      return;
    }

    // B-1668: the offset counts server-paged rows only — a deep-linked row or
    // an unstarred row older than the paged window would skip one forever.
    windowRefresher.setLoadingMore(projectId, true);
    let response: Response;
    try {
      response = await api.projectSessions(projectId, {
        limit: 20,
        offset: computeNextSessionOffset(project),
      });
    } finally {
      windowRefresher.setLoadingMore(projectId, false);
    }

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string | { message?: string } };
      const errorPayload = payload.error;
      const message =
        typeof errorPayload === 'string'
          ? errorPayload
          : errorPayload && typeof errorPayload === 'object' && errorPayload.message
            ? errorPayload.message
            : `Failed to load more sessions for project ${projectId}`;
      throw new Error(message);
    }

    const sessionsPage = (await response.json()) as ProjectSessionsPage;

    windowRefresher.bumpGeneration([projectId]);
    setProjects((previousProjects) =>
      previousProjects.map((candidate) =>
        candidate.projectId === projectId ? mergeProjectSessionPage(candidate, sessionsPage) : candidate),
    );
    // B-1668: an updater, not a value captured inside the setProjects updater
    // above — React may run that one later, after this line already read null.
    setSelectedProject((current) =>
      current?.projectId === projectId ? mergeProjectSessionPage(current, sessionsPage) : current);
  }, [projects, windowRefresher]);

  // `projectId` is the DB identifier passed from the sidebar's delete flow
  // after the migration away from folder-derived project names.
  const handleProjectDelete = useCallback(
    (projectId: string) => {
      if (selectedProject?.projectId === projectId) {
        setSelectedProject(null);
        setSelectedSession(null);
        navigate('/');
      }

      setProjects((prevProjects) => prevProjects.filter((project) => project.projectId !== projectId));
    },
    [navigate, selectedProject?.projectId],
  );

  // Archive removes the project from the list without resetting selection or
  // navigating — the selected project/session remain valid until the user acts.
  const handleProjectArchive = useCallback(
    (projectId: string) => {
      setProjects((prevProjects) => prevProjects.filter((project) => project.projectId !== projectId));
    },
    [],
  );

  const sidebarSharedProps = useMemo(
    () => ({
      projects,
      selectedProject,
      selectedSession,
      onProjectSelect: handleProjectSelect,
      onSessionSelect: handleSessionSelect,
      onNewSession: handleNewSession,
      onSessionDelete: handleSessionDelete,
      onLoadMoreSessions: loadMoreProjectSessions,
      onProjectDelete: handleProjectDelete,
      onProjectArchive: handleProjectArchive,
      isLoading: isLoadingProjects,
      loadingProgress,
      onRefresh: handleSidebarRefresh,
      onShowSettings: (destination?: SettingsDeepLink) => openSettings(destination?.tab ?? 'agents', destination),
      isMobile,
    }),
    [
      handleNewSession,
      handleProjectDelete,
      handleProjectArchive,
      handleProjectSelect,
      handleSessionDelete,
      loadMoreProjectSessions,
      handleSessionSelect,
      handleSidebarRefresh,
      isLoadingProjects,
      isMobile,
      loadingProgress,
      projects,
      setActiveTab,
      selectedProject,
      selectedSession,
      openSettings,
    ],
  );

  return {
    projects,
    selectedProject,
    selectedSession,
    activeTab,
    sidebarOpen,
    isLoadingProjects,
    /** The list is final for now: not loading, and not the empty one of a starting server. */
    projectsLoaded: !isLoadingProjects && projectsSnapshotSignal.state !== 'initializing',
    loadingProgress,
    isInputFocused,
    showSettings,
    settingsInitialTab,
    settingsDeepLink,
    externalMessageUpdate,
    newSessionTrigger,
    deepLinkResolution,
    setActiveTab,
    setSidebarOpen,
    setIsInputFocused,
    setShowSettings,
    openSettings,
    closeSettings,
    fetchProjects,
    refreshProjectsSilently,
    sidebarSharedProps,
    handleProjectSelect,
    selectProjectForTool,
    handleSessionSelect,
    handleNewSession,
    handleSessionDelete,
    loadMoreProjectSessions,
    handleProjectDelete,
    handleProjectArchive,
    handleSidebarRefresh,
    handleSelectedSessionClosedChange,
    retryDeepLinkResolution,
    revokedAccessNotice,
    dismissRevokedAccessNotice,
  };
}
