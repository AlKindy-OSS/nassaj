import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import WebSocketContext from '../../contexts/WebSocketContext';

import { fetchUnreadCount } from './notificationsApi';

const ANNOUNCE_BATCH_MS = 3000;
const REANNOUNCE_GAP_MS = 50;

/**
 * Stale-response guard (ADR-238 §4, L16). Frames carry no version, so frames
 * and count-bearing requests share one logical clock: a response applies only
 * when its request started after the last applied frame or response.
 */
export function useGuardedCount() {
  const [unreadCount, setUnreadCount] = useState(0);
  /** The first count fetch settled; frames before it are a baseline (qa M1/L4). */
  const settledRef = useRef(false);
  const clockRef = useRef(0);
  const appliedRef = useRef(0);
  const countRef = useRef(0);
  const tick = useCallback(() => { clockRef.current += 1; return clockRef.current; }, []);
  const apply = useCallback((count: number, startedAt: number) => {
    if (startedAt <= appliedRef.current) return;
    appliedRef.current = startedAt;
    countRef.current = count;
    setUnreadCount(count);
  }, []);
  return { unreadCount, countRef, settledRef, tick, apply };
}

export type CountGuard = ReturnType<typeof useGuardedCount>;
export type GuardedCount = Pick<CountGuard, 'tick' | 'apply'>;

/**
 * The single polite live region's text (ADR-238 §7). `announce` batches a
 * count of new arrivals over ~3 s; `say` speaks one message now (the toast)
 * and drops a pending count so nothing is announced twice.
 */
export function useArrivalAnnouncer() {
  const { t } = useTranslation('chat');
  const [text, setText] = useState('');
  const pendingRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => { if (timerRef.current) clearTimeout(timerRef.current); timerRef.current = null; };
  useEffect(() => clear, []);
  const speak = useCallback((message: string) => {
    // Clear first so an identical message is announced again.
    setText('');
    timerRef.current = setTimeout(() => { timerRef.current = null; setText(message); }, REANNOUNCE_GAP_MS);
  }, []);
  const announce = useCallback((added: number) => {
    pendingRef.current += added;
    if (timerRef.current) return;
    timerRef.current = setTimeout(() => {
      const count = pendingRef.current;
      pendingRef.current = 0;
      speak(t('mentionNotifications.announce', { count }));
    }, ANNOUNCE_BATCH_MS);
  }, [speak, t]);
  const say = useCallback((message: string) => { clear(); pendingRef.current = 0; speak(message); }, [speak]);
  return { text, announce, say };
}

export type CountEvents = {
  /** Every applied frame (keeps an open panel in sync). */
  onFrame: () => void;
  /** Unread rose by `delta` after the first count settled. */
  onArrival: (delta: number) => void;
  /** The identity changed (the socket cleared its count). */
  onReset: () => void;
};

/** The count fetch: on mount, after a reconnect and on window focus. */
export function useCountRefresh(available: boolean, { settledRef, tick, apply }: CountGuard) {
  const reconnectEpoch = useContext(WebSocketContext)?.reconnectEpoch ?? 0;
  const refreshCount = useCallback(async () => {
    if (!available) return;
    const startedAt = tick();
    const count = await fetchUnreadCount().catch(() => null);
    settledRef.current = true;
    if (count !== null) apply(count, startedAt);
  }, [apply, available, settledRef, tick]);

  useEffect(() => { void refreshCount(); }, [refreshCount, reconnectEpoch]);
  useEffect(() => {
    if (!available) return undefined;
    const onFocus = () => { void refreshCount(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [available, refreshCount]);
  return refreshCount;
}

/**
 * The `/ws` count frame. A frame present at mount, any frame before the first
 * fetch settled (qa M1/L4) and the first frame after an identity change are a
 * baseline, never arrivals.
 */
export function useCountFrames(available: boolean, { countRef, settledRef, tick, apply }: CountGuard, events: CountEvents) {
  const frame = useContext(WebSocketContext)?.notificationsCount ?? null;
  const mountSeqRef = useRef(frame?.seq ?? 0);
  const baselineRef = useRef(false);
  const hadFrameRef = useRef(frame !== null);
  const eventsRef = useRef(events);
  eventsRef.current = events;

  useEffect(() => {
    if (!available) return;
    if (!frame) {
      if (hadFrameRef.current) { hadFrameRef.current = false; baselineRef.current = true; eventsRef.current.onReset(); }
      return;
    }
    hadFrameRef.current = true;
    if (frame.seq <= mountSeqRef.current) return;
    const previous = countRef.current;
    apply(frame.unreadCount, tick());
    eventsRef.current.onFrame();
    const baseline = baselineRef.current || !settledRef.current;
    baselineRef.current = false;
    if (!baseline && frame.unreadCount > previous) eventsRef.current.onArrival(frame.unreadCount - previous);
  // Keyed on the frame's seq: a repeated value is still an arrival.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available, frame?.seq, frame === null]);
}
