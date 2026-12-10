import { useEffect, useMemo, useRef, useState } from 'react';

import type { DeepLinkRoom } from '../mention-notifications/useMentionDeepLink';

import { getInternalMessage, getInternalMessages, hasInternalRoom, type InternalMessage } from './internalSessionChatApi';

/** ADR-238 §6: one page of the deep-link paging (the server caps it at 100). */
const OLDER_PAGE_LIMIT = 100;
const LOAD_WAIT_MS = 5000;

type Ref<T> = { current: T };
type LoadState = { sessionId: string | null; promise: Promise<boolean> };

const bySequence = (list: InternalMessage[]) => [...list].sort((a, b) => a.sequence - b.sequence);
const mergeById = (held: InternalMessage[], incoming: InternalMessage[]) => {
  const byId = new Map(held.map((message) => [message.id, message]));
  incoming.forEach((message) => byId.set(message.id, message));
  return bySequence([...byId.values()]);
};

const waitForLoad = async (loadRef: Ref<LoadState>, id: string) => {
  // The load effect may not have run yet for a session selected this render.
  const deadline = Date.now() + LOAD_WAIT_MS;
  while (loadRef.current.sessionId !== id) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return loadRef.current.promise;
};

type Options = {
  sessionId: string | null | undefined;
  /** The server capability (ADR-187 §4); off means no request at all. */
  enabled: boolean;
};

/** What the timeline and a mention deep link need from a session's stored team room. */
export type TeamRoomHistory = {
  messages: InternalMessage[];
  /** ADR-238 §6: the room side of a mention deep link (load wait, lookup, paging). */
  deepLink: DeepLinkRoom;
};

/**
 * T-2166: a session's past team-room messages, read-only. The room can no
 * longer be written (person notes replace it, ADR-243), so this loads the room
 * and its newest page once per session with GETs only and opens no socket.
 * Every read names its session and answers nothing for any other one (B-1666).
 */
export function useTeamRoomHistory({ sessionId, enabled }: Options): TeamRoomHistory | null {
  const [messages, setMessages] = useState<InternalMessage[]>([]);
  const sessionRef = useRef(sessionId);
  const messagesRef = useRef<InternalMessage[]>([]);
  messagesRef.current = messages;
  const loadRef = useRef<LoadState>({ sessionId: null, promise: Promise.resolve(false) });

  useEffect(() => {
    sessionRef.current = sessionId;
    const controller = new AbortController();
    setMessages([]); messagesRef.current = [];
    let settle: (loaded: boolean) => void = () => undefined;
    loadRef.current = { sessionId: sessionId ?? null, promise: new Promise<boolean>((resolve) => { settle = resolve; }) };
    if (!enabled || !sessionId) { settle(false); return () => controller.abort(); }
    void hasInternalRoom(sessionId, controller.signal).then(async (found) => {
      if (!found || controller.signal.aborted) { settle(false); return; }
      const page = await getInternalMessages(sessionId, controller.signal).catch(() => []);
      if (!controller.signal.aborted) { messagesRef.current = bySequence(page); setMessages(messagesRef.current); }
      settle(!controller.signal.aborted);
    }).catch(() => settle(false));
    return () => { controller.abort(); settle(false); };
  }, [enabled, sessionId]);

  const deepLink = useMemo<DeepLinkRoom>(() => ({
    whenLoaded: (id) => waitForLoad(loadRef, id),
    fetchMessage: async (id, messageId, signal) => (
      sessionRef.current === id ? getInternalMessage(id, messageId, signal).catch(() => null) : null
    ),
    floor: () => messagesRef.current[0]?.sequence ?? null,
    // Nothing new is ever merged in, so the floor never resets.
    floorEpoch: () => 0,
    loadOlder: async (id, beforeSequence, signal) => {
      if (sessionRef.current !== id) return 0;
      const page = await getInternalMessages(id, signal, { beforeSequence, limit: OLDER_PAGE_LIMIT }).catch(() => []);
      const older = page.filter((message) => message.sequence < beforeSequence);
      if (signal.aborted || sessionRef.current !== id || older.length === 0) return 0;
      messagesRef.current = mergeById(messagesRef.current, older);
      setMessages((current) => mergeById(current, older));
      return older.length;
    },
  }), []);

  if (!sessionId || !enabled) return null;
  return { messages, deepLink };
}
