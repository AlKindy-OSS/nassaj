import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { fetchNotifications, type MentionNotification } from './notificationsApi';

/** One visible toast: the newest new mention and how many arrived while it showed. */
export type MentionToastState = { item: MentionNotification; count: number };

const FETCH_DEBOUNCE_MS = 500;

function routeSessionId(pathname: string): string | null {
  const match = /^\/session\/([^/?#]+)\/?$/.exec(pathname);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

/**
 * The user already sees this message: its session is open and the bubble is in
 * the viewport. A main-chat row (ADR-239 Slice 1) has no bubble anchor yet, so it
 * always toasts.
 */
function isOnScreen(item: MentionNotification, pathname: string): boolean {
  if (!item.messageId || routeSessionId(pathname) !== item.sessionId) return false;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(item.messageId) : item.messageId;
  const rect = document.querySelector(`[data-internal-message-id="${escaped}"]`)?.getBoundingClientRect();
  return Boolean(rect && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight);
}

/** The newest `delta` unread rows above the highest id already seen. */
function pickNew(items: MentionNotification[], highest: number | null, delta: number) {
  return items.filter((row) => !row.readAt && (highest === null || row.id > highest)).slice(0, delta);
}

type Speech = { announce: (added: number) => void; say: (message: string) => void };

/**
 * T-2142 toast (owner 2026-12-05): on an arrival, one debounced list fetch finds
 * the new rows; at most one toast is visible and later arrivals fold into its
 * count. The live region speaks the toast text instead of the batched count.
 */
export function useMentionToasts({ announce, say }: Speech) {
  const { t } = useTranslation('chat');
  const { pathname } = useLocation();
  const [toast, setToast] = useState<MentionToastState | null>(null);
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const pathRef = useRef(pathname);
  pathRef.current = pathname;
  const pendingRef = useRef(0);
  const highestRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Bumped by `clear`/`reset`: a fetch already in flight then shows nothing. */
  const generationRef = useRef(0);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const noteSeen = useCallback((items: MentionNotification[]) => {
    for (const row of items) highestRef.current = Math.max(highestRef.current ?? 0, row.id);
  }, []);

  const run = useCallback(async () => {
    timerRef.current = null;
    const delta = pendingRef.current;
    pendingRef.current = 0;
    const generation = generationRef.current;
    const page = await fetchNotifications(null).catch(() => null);
    if (generation !== generationRef.current) return;
    const fresh = page ? pickNew(page.items, highestRef.current, delta) : [];
    if (page) noteSeen(page.items);
    if (fresh.length === 0) { announce(delta); return; }
    const shown = fresh.filter((row) => !isOnScreen(row, pathRef.current));
    if (shown.length === 0) return;
    const next = { item: shown[0], count: (toastRef.current?.count ?? 0) + shown.length };
    setToast(next);
    say(next.count > 1
      ? t('mentionNotifications.toast.many', { count: next.count })
      : t(toastSingleKey(next.item), toastNames(next.item, t)));
  }, [announce, noteSeen, say, t]);

  const push = useCallback((delta: number) => {
    pendingRef.current += delta;
    if (!timerRef.current) timerRef.current = setTimeout(() => { void run(); }, FETCH_DEBOUNCE_MS);
  }, [run]);

  const dismiss = useCallback(() => setToast(null), []);
  /** The panel opened: drop the visible toast and any pending one, keep what was seen. */
  const clear = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    pendingRef.current = 0;
    generationRef.current += 1;
    setToast(null);
  }, []);
  const reset = useCallback(() => {
    clear();
    highestRef.current = null;
  }, [clear]);
  return { toast, push, dismiss, clear, reset, noteSeen };
}

/** Interpolation values for one row: actor and masked session title, with fallbacks. */
/** The one-item sentence: a mention, or (ADR-243) a note left for the reader. */
export const toastSingleKey = (item: Pick<MentionNotification, 'kind'>): string => (
  item.kind === 'chat_note' ? 'mentionNotifications.toast.singleNote' : 'mentionNotifications.toast.single'
);

export function toastNames(item: MentionNotification, t: (key: string) => string) {
  return {
    name: item.actor?.username ?? t('mentionNotifications.unknownActor'),
    title: item.sessionTitle || t('mentionNotifications.untitledSession'),
  };
}
