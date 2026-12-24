import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, type Location } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { alertDialog } from '../../shared/dialogs';
import type { Project } from '../../types/app';
import { draftKeyFor, placeDraft, transferDraft } from '../chat/drafts/draftStore';

import { openReminder, reminderIdFromSearch } from './remindersApi';

type Options = {
  projects: Project[];
  /** The project list is final, so an empty one means the member has none. */
  projectsLoaded: boolean;
  selectedProject: Project | null;
  /** A conversation is open, by selection or by its URL. */
  hasSession: boolean;
  newSessionTrigger: number;
  handleNewSession: (project: Project) => void;
  /** The reminder was marked read: the bell refetches. */
  onRead: () => void;
};

/** The new chat a reminder opened: its project and the new-session signal that made it. */
type OpenedChat = { projectId: string; projectMissing: boolean; trigger: number };

const newChatKey = (projectId: string) => draftKeyFor(projectId, null)!;

/** The chat stays "opened from a reminder" until a conversation starts or another chat is chosen. */
function useOpenedChat({ selectedProject, hasSession, newSessionTrigger }: Options) {
  const [opened, setOpened] = useState<OpenedChat | null>(null);
  const reachedRef = useRef(false);
  const onScreen = opened !== null && !hasSession
    && newSessionTrigger === opened.trigger && selectedProject?.projectId === opened.projectId;
  useEffect(() => {
    if (onScreen) reachedRef.current = true;
    // Before it is reached, the URL still names the chat being left.
    else if (reachedRef.current) { reachedRef.current = false; setOpened(null); }
  }, [onScreen]);
  const open = useCallback((chat: OpenedChat) => { reachedRef.current = false; setOpened(chat); }, []);
  return { chat: onScreen ? opened : null, open };
}

/** The last page that was not a reminder link; home when the app was opened by one. */
function useReturnPath({ pathname, search }: Location) {
  const path = useRef('/');
  useEffect(() => {
    if (reminderIdFromSearch(search) === undefined) path.current = `${pathname}${search}`;
  }, [pathname, search]);
  return path;
}

/** Moves the draft to another project's new chat; without room to store it, nothing changes. */
function useProjectSwitch(projects: Project[], chat: OpenedChat | null, startChat: (project: Project, projectMissing: boolean) => void) {
  const { t } = useTranslation('common');
  const switchingRef = useRef(false);
  return useCallback(async (projectId: string) => {
    const target = projects.find((project) => project.projectId === projectId);
    if (!chat || !target || projectId === chat.projectId || switchingRef.current) return;
    switchingRef.current = true;
    const moved = await transferDraft(newChatKey(chat.projectId), newChatKey(projectId));
    switchingRef.current = false;
    if (moved) startChat(target, false);
    else void alertDialog(t('reminders.storageFull'));
  }, [chat, projects, startChat, t]);
}

/**
 * ADR-281 §6: consumes `/?reminder=<id>` once the project list is loaded. The reminder is
 * marked read and its text becomes the unsent draft of a new chat in its project. When that
 * cannot be done, the member is told and returns to the page the link was opened from.
 */
export function useReminderOpener(options: Options) {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation('common');
  const returnPath = useReturnPath(location);
  const latest = useRef({ options, locationKey: location.key });
  latest.current = { options, locationKey: location.key };
  const handledRef = useRef<string | null>(null);
  const { chat, open } = useOpenedChat(options);

  const startChat = useCallback((project: Project, projectMissing: boolean) => {
    const { handleNewSession, newSessionTrigger } = latest.current.options;
    open({ projectId: project.projectId, projectMissing, trigger: newSessionTrigger + 1 });
    handleNewSession(project);
  }, [open]);

  const fail = useCallback((message: 'notificationCenter.error' | 'reminders.storageFull') => {
    navigate(returnPath.current, { replace: true });
    void alertDialog(t(message));
  }, [navigate, returnPath, t]);

  const consume = useCallback(async (id: number, locationKey: string) => {
    // Undefined: the request failed. Null: there is no such reminder.
    const reminder = await openReminder(id).catch(() => undefined);
    if (reminder) latest.current.options.onRead();
    // The member went elsewhere meanwhile; the reminder stays in the bell.
    if (latest.current.locationKey !== locationKey) return;
    if (reminder === undefined) { fail('notificationCenter.error'); return; }
    if (!reminder) { navigate('/', { replace: true }); return; }
    const { projects, selectedProject } = latest.current.options;
    const own = projects.find((project) => project.projectId === reminder.projectId);
    const target = own ?? projects.find((project) => project.projectId === selectedProject?.projectId) ?? projects[0];
    const placed = await placeDraft(newChatKey(target.projectId), { text: reminder.text, images: [], files: [] });
    if (!placed) { fail('reminders.storageFull'); return; }
    navigate('/', { replace: true });
    startChat(target, !own);
  }, [fail, navigate, startChat]);

  const id = location.pathname === '/' ? reminderIdFromSearch(location.search) : undefined;
  const hasProjects = options.projects.length > 0;
  useEffect(() => {
    if (id === undefined || !options.projectsLoaded || handledRef.current === location.key) return;
    handledRef.current = location.key;
    if (id === null) navigate('/', { replace: true });
    else if (!hasProjects) fail('notificationCenter.error');
    else void consume(id, location.key);
  }, [consume, fail, hasProjects, id, location.key, navigate, options.projectsLoaded]);

  return { chat, switchProject: useProjectSwitch(options.projects, chat, startChat) };
}
