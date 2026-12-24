import { useCallback, useContext, useEffect, useRef, useState } from 'react';

import WebSocketContext from '../../contexts/WebSocketContext';

import { claimReminderToasts, fetchReminders, markAllRemindersRead, type Reminder } from './remindersApi';

export type RemindersState = {
  status: 'loading' | 'ready' | 'error';
  items: Reminder[];
  unreadCount: number;
};

const INITIAL: RemindersState = { status: 'loading', items: [], unreadCount: 0 };

/**
 * The toasts this tab won (ADR-281 §4, §9). It claims only when a list says one is
 * pending, the tab is visible and the panel is closed. One list allows one claim, so
 * neither an empty nor a failed claim repeats by itself.
 */
function useClaimedToasts(panelOpen: boolean) {
  const [queue, setQueue] = useState<Reminder[]>([]);
  const wantedRef = useRef(false);
  const claimingRef = useRef(false);
  const panelOpenRef = useRef(panelOpen);
  panelOpenRef.current = panelOpen;

  const claim = useCallback(async () => {
    if (!wantedRef.current || claimingRef.current || panelOpenRef.current || document.visibilityState !== 'visible') return;
    wantedRef.current = false;
    claimingRef.current = true;
    const claimed = await claimReminderToasts().catch(() => []);
    claimingRef.current = false;
    setQueue((current) => [...current, ...claimed.filter((item) => !current.some((held) => held.id === item.id))]);
    // A list that arrived meanwhile may have named a newer one.
    void claim();
  }, []);

  /** A fresh list: reminders read elsewhere leave the queue, pending ones are claimed. */
  const noteList = useCallback((items: Reminder[]) => {
    const read = new Set(items.filter((item) => item.readAt).map((item) => item.id));
    setQueue((current) => (current.some((item) => read.has(item.id)) ? current.filter((item) => !read.has(item.id)) : current));
    wantedRef.current = items.some((item) => item.toastPending);
    void claim();
  }, [claim]);

  useEffect(() => { if (!panelOpen) void claim(); }, [claim, panelOpen]);

  const dismiss = useCallback((id: number) => setQueue((current) => current.filter((item) => item.id !== id)), []);
  const clear = useCallback(() => setQueue([]), []);
  return { toast: panelOpen ? null : queue[0] ?? null, noteList, dismiss, clear };
}

/**
 * ADR-281 §6: the member's fired reminders, their unread count and the one toast on
 * screen. Refetched on load, reconnect, `reminders.changed` and when the tab shows again.
 */
export function useReminders(panelOpen: boolean) {
  const socket = useContext(WebSocketContext);
  const reconnectEpoch = socket?.reconnectEpoch ?? 0;
  const remindersSeq = socket?.remindersSeq ?? 0;
  const [state, setState] = useState<RemindersState>(INITIAL);
  const latestRequestRef = useRef(0);
  const { toast, noteList, dismiss, clear } = useClaimedToasts(panelOpen);

  const refresh = useCallback(async () => {
    latestRequestRef.current += 1;
    const request = latestRequestRef.current;
    const list = await fetchReminders().catch(() => null);
    if (request !== latestRequestRef.current) return;
    if (!list) {
      setState((current) => (current.status === 'ready' ? current : { ...current, status: 'error' }));
      return;
    }
    setState({ status: 'ready', ...list });
    noteList(list.items);
  }, [noteList]);

  useEffect(() => { void refresh(); }, [refresh, reconnectEpoch, remindersSeq]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refresh]);

  const markAllRead = useCallback(async () => {
    const confirmed = await markAllRemindersRead().then(() => true, () => false);
    if (!confirmed) return;
    clear();
    await refresh();
  }, [clear, refresh]);

  return { state, toast, refresh, dismiss, markAllRead };
}
