import {
  createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useInternalSessionChatCapability } from '../../stores/serverCapabilitiesStore';
import ReminderToast from '../reminders/ReminderToast';
import type { Reminder } from '../reminders/remindersApi';
import { useReminders, type RemindersState } from '../reminders/useReminders';
import { useTimeZonePreference } from '../reminders/useTimeZonePreference';

import MentionToast from './MentionToast';
import {
  fetchNotifications, markAllNotificationsRead, markNotificationRead, type MentionNotification, type NotificationPage,
} from './notificationsApi';
import NotificationsPanel from './NotificationsPanel';
import { ToastStack } from './ToastFrame';
import { useMentionToasts } from './useMentionToasts';
import {
  useArrivalAnnouncer, useCountFrames, useCountRefresh, useGuardedCount, type GuardedCount,
} from './useNotificationCount';

export type NotificationListState = {
  status: 'idle' | 'loading' | 'ready' | 'error';
  items: MentionNotification[];
  nextCursor: number | null;
  loadingMore: boolean;
  moreFailed: boolean;
};

export type LoadMoreResult = { appended: number; exhausted: boolean };

export type NotificationsContextValue = {
  /** Mentions capability present: mention requests are allowed. Reminders do not need it. */
  available: boolean;
  /** Mentions and reminders together. */
  unreadCount: number;
  panelId: string;
  /** The bell that opened the panel; focus returns to it on Esc. */
  opener: HTMLElement | null;
  toggle: (trigger: HTMLElement) => void;
  close: (restoreFocus: boolean) => void;
  list: NotificationListState;
  reminders: RemindersState;
  retry: () => void;
  /** Appends the next page: rows appended, and whether the list has no further page. */
  loadMore: () => Promise<LoadMoreResult>;
  markRead: (item: MentionNotification) => void;
  markAllRead: () => void;
  /** Refetches both counts, plus the mention list when the panel is open. */
  refresh: () => void;
};

const NotificationsContext = createContext<NotificationsContextValue | null>(null);

/** The provider's state, or null outside it (tests, standalone routes). */
export const useNotifications = () => useContext(NotificationsContext);

/** The bell on screen now (sidebar, rail or header); focus returns to it when the panel closes. */
function visibleBell(): HTMLElement | null {
  const bells = [...document.querySelectorAll<HTMLElement>('[data-notification-bell]')];
  return bells.find((bell) => bell.getClientRects().length > 0) ?? bells[0] ?? null;
}

const NOT_LOADED: LoadMoreResult = { appended: 0, exhausted: false };
const IDLE_LIST: NotificationListState = { status: 'idle', items: [], nextCursor: null, loadingMore: false, moreFailed: false };

type ListSetter = (update: (current: NotificationListState) => NotificationListState) => void;

/** Read marks: optimistic on the row, the count from the server's answer. */
function useReadMarks({ tick, apply }: GuardedCount, setList: ListSetter) {
  const markLocal = useCallback((match: (row: MentionNotification) => boolean) => {
    const readAt = new Date().toISOString();
    setList((current) => ({ ...current, items: current.items.map((row) => (!row.readAt && match(row) ? { ...row, readAt } : row)) }));
  }, []);

  const markRead = useCallback((item: MentionNotification) => {
    if (item.readAt) return;
    const startedAt = tick();
    markLocal((row) => row.id === item.id);
    void markNotificationRead(item.id).then((count) => { if (count !== null) apply(count, startedAt); }).catch(() => undefined);
  }, [apply, markLocal, tick]);

  const markAllRead = useCallback(() => {
    const startedAt = tick();
    void markAllNotificationsRead().then((count) => {
      if (count === null) return;
      apply(count, startedAt);
      markLocal(() => true);
    }).catch(() => undefined);
  }, [apply, markLocal, tick]);

  return { markRead, markAllRead };
}

/** A fresh first page over the held list: newer rows replace it, older loaded pages stay. */
function mergeFirstPage(current: NotificationListState, page: NotificationPage): NotificationListState {
  if (current.status !== 'ready') return current;
  const lowest = Math.min(...page.items.map((row) => row.id));
  const older = page.items.length ? current.items.filter((row) => row.id < lowest) : [];
  return { ...current, items: [...page.items, ...older], nextCursor: older.length ? current.nextCursor : page.nextCursor };
}

/** The open panel's list: first page, silent re-sync, "load more" and read marks. */
function useNotificationList({ tick, apply }: GuardedCount, onSeen: (items: MentionNotification[]) => void) {
  const [list, setList] = useState<NotificationListState>(IDLE_LIST);
  const abortRef = useRef<AbortController | null>(null);

  const fetchPage = useCallback(async (cursor: number | null, signal?: AbortSignal) => {
    const startedAt = tick();
    const page = await fetchNotifications(cursor, signal).catch(() => null);
    if (signal?.aborted) return 'aborted' as const;
    if (!page) return null;
    apply(page.unreadCount, startedAt);
    onSeen(page.items);
    return page;
  }, [apply, onSeen, tick]);

  const loadFirst = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setList({ ...IDLE_LIST, status: 'loading' });
    const page = await fetchPage(null, controller.signal);
    if (page === 'aborted') return;
    if (!page) { setList({ ...IDLE_LIST, status: 'error' }); return; }
    setList({ ...IDLE_LIST, status: 'ready', items: page.items, nextCursor: page.nextCursor });
  }, [fetchPage]);

  /** A frame while open (another tab read or a new row): re-sync without a loading state. */
  const syncFirst = useCallback(async () => {
    const page = await fetchPage(null, abortRef.current?.signal);
    if (page && page !== 'aborted') setList((current) => mergeFirstPage(current, page));
  }, [fetchPage]);

  const loadMore = useCallback(async (): Promise<LoadMoreResult> => {
    if (list.nextCursor === null || list.loadingMore) return NOT_LOADED;
    setList((current) => ({ ...current, loadingMore: true, moreFailed: false }));
    const page = await fetchPage(list.nextCursor, abortRef.current?.signal);
    if (page === 'aborted') return NOT_LOADED;
    if (!page) { setList((current) => ({ ...current, loadingMore: false, moreFailed: true })); return NOT_LOADED; }
    setList((current) => ({ ...current, items: [...current.items, ...page.items], nextCursor: page.nextCursor, loadingMore: false }));
    return { appended: page.items.length, exhausted: page.nextCursor === null };
  }, [fetchPage, list.loadingMore, list.nextCursor]);

  const { markRead, markAllRead } = useReadMarks({ tick, apply }, setList);
  const abort = useCallback(() => abortRef.current?.abort(), []);
  return { list, loadFirst, syncFirst, loadMore, markRead, markAllRead, abort };
}

/** Which bell opened the panel; closing can hand focus back to it. */
function usePanelOpener(onOpen: () => void, onClose: () => void) {
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const close = useCallback((restoreFocus: boolean) => {
    onClose();
    const trigger = openerRef.current;
    openerRef.current = null;
    setOpener(null);
    if (restoreFocus) trigger?.focus();
  }, [onClose]);
  const toggle = useCallback((trigger: HTMLElement) => {
    if (openerRef.current) { close(false); return; }
    openerRef.current = trigger;
    setOpener(trigger);
    onOpen();
  }, [close, onOpen]);
  return { opener, close, toggle };
}

type ContextParts = Pick<NotificationsContextValue, 'available' | 'panelId' | 'opener' | 'toggle' | 'close'> & {
  mentions: ReturnType<typeof useNotificationList>;
  reminders: ReturnType<typeof useReminders>;
  refreshCount: () => Promise<void>;
  mentionCount: number;
};

/** One value for the bells and the panel: both sources behind a single count and action. */
function useContextValue(parts: ContextParts): NotificationsContextValue {
  const { available, panelId, opener, toggle, close, mentions, reminders, refreshCount, mentionCount } = parts;
  const { list, loadFirst, loadMore, markRead, markAllRead: markMentionsRead } = mentions;
  const { state, refresh: refreshReminders, markAllRead: markRemindersRead } = reminders;
  const reload = useCallback(() => {
    if (available) void loadFirst();
    void refreshReminders();
  }, [available, loadFirst, refreshReminders]);
  const refresh = useCallback(() => {
    void refreshCount();
    if (opener) reload(); else void refreshReminders();
  }, [opener, refreshCount, refreshReminders, reload]);
  const markAllRead = useCallback(() => {
    if (mentionCount > 0) markMentionsRead();
    if (state.unreadCount > 0) void markRemindersRead();
  }, [markMentionsRead, markRemindersRead, mentionCount, state.unreadCount]);
  return useMemo(() => ({
    available, unreadCount: mentionCount + state.unreadCount, panelId, opener, toggle, close, list,
    reminders: state, retry: reload, loadMore, markRead, markAllRead, refresh,
  }), [available, close, list, loadMore, markAllRead, markRead, mentionCount, opener, panelId, refresh, reload, state, toggle]);
}

type ToastsProps = {
  mentions: ReturnType<typeof useMentionToasts>;
  reminders: ReturnType<typeof useReminders>;
  markRead: NotificationsContextValue['markRead'];
  toggle: NotificationsContextValue['toggle'];
};

/** A due reminder on top, a mention below it. */
function NotificationToasts({ mentions, reminders, markRead, toggle }: ToastsProps) {
  const due = reminders.toast;
  if (!due && !mentions.toast) return null;
  return (
    <ToastStack>
      {due && <ReminderToast reminder={due} onDismiss={() => reminders.dismiss(due.id)} />}
      {mentions.toast && (
        <MentionToast
          toast={mentions.toast}
          onDismiss={mentions.dismiss}
          onOpen={(item) => { markRead(item); mentions.dismiss(); }}
          onOpenPanel={() => { mentions.dismiss(); const bell = visibleBell(); if (bell) toggle(bell); }}
        />
      )}
    </ToastStack>
  );
}

/** Speaks each reminder once when its toast comes on screen. */
function useSpokenReminder(toast: Reminder | null, say: (message: string) => void) {
  const { t } = useTranslation('common');
  const spokenRef = useRef<number | null>(null);
  useEffect(() => {
    if (!toast || spokenRef.current === toast.id) return;
    spokenRef.current = toast.id;
    say(t('reminders.announce', { text: toast.text }));
  }, [say, t, toast]);
}

/**
 * ADR-238 §5 (M10): the single owner of mention notifications on the client —
 * capability check, `unread-count` and list fetches, the `/ws` count slice, the
 * stale guard, the live region, the one panel and the toasts. ADR-281 adds the
 * reminders to the same bell, panel and live region. Bells are views of it.
 */
export function NotificationsProvider({ children }: { children: ReactNode }) {
  const available = useInternalSessionChatCapability().notifications;
  const { text: liveText, announce, say } = useArrivalAnnouncer();
  const toasts = useMentionToasts({ announce, say });
  // Declared in dependency order: count clock, list, panel opener, then the
  // frame handler that reads the opener and the list.
  const guard = useGuardedCount();
  const refreshCount = useCountRefresh(available, guard);
  const mentions = useNotificationList(guard, toasts.noteSeen);
  const { clear: clearToasts } = toasts;
  const { abort, loadFirst } = mentions;
  const onOpen = useCallback(() => {
    clearToasts();
    if (available) { void refreshCount(); void loadFirst(); }
  }, [available, clearToasts, loadFirst, refreshCount]);
  const { opener, close, toggle } = usePanelOpener(onOpen, abort);
  const reminders = useReminders(opener !== null);
  useTimeZonePreference();
  useSpokenReminder(reminders.toast, say);
  useCountFrames(available, guard, {
    onFrame: () => { if (opener) void mentions.syncFirst(); },
    onArrival: (delta) => { if (opener) announce(delta); else toasts.push(delta); },
    onReset: toasts.reset,
  });
  const panelId = useId();
  const value = useContextValue({
    available, panelId, opener, toggle, close, mentions, reminders, refreshCount, mentionCount: guard.unreadCount,
  });

  return (
    <NotificationsContext.Provider value={value}>
      {children}
      <p className="sr-only" role="status" aria-live="polite">{liveText}</p>
      {opener ? <NotificationsPanel /> : (
        <NotificationToasts mentions={toasts} reminders={reminders} markRead={mentions.markRead} toggle={toggle} />
      )}
    </NotificationsContext.Provider>
  );
}
