import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalAuth } from '../auth/context/AuthContext';
import type { DeepLinkRoom } from '../mention-notifications/useMentionDeepLink';

import {
  createInternalRoom, getInternalMessage, getInternalMessages, getInternalRoom, markInternalRead, revalidateInternalRoom,
  sendInternalMessage, type InternalMember, type InternalMessage, type InternalRoom,
} from './internalSessionChatApi';
import { clearInternalSessionChatState, setInternalMentionCount } from './internalSessionChatStore';
import { useInternalSessionChatRealtime, type InternalChatFrame } from './useInternalSessionChatRealtime';

const bySequence = (list: InternalMessage[]) => [...list].sort((a, b) => a.sequence - b.sequence);
const upsert = (list: InternalMessage[], message: InternalMessage) =>
  bySequence([...list.filter((item) => item.id !== message.id), message]);
const mergeById = (held: InternalMessage[], incoming: InternalMessage[]) => {
  const byId = new Map(held.map((message) => [message.id, message]));
  incoming.forEach((message) => byId.set(message.id, message));
  return bySequence([...byId.values()]);
};
/** ADR-238 §6: one page of the deep-link paging (the server caps it at 100). */
const OLDER_PAGE_LIMIT = 100;
const LOAD_WAIT_MS = 5000;

/**
 * ADR-238 §6 (M4): folds the newest page into the held list instead of
 * replacing it, so messages paged in below it (a deep-link target) stay. Only a
 * page that does not connect (its lowest sequence above the held highest + 1)
 * replaces the list; `reset` tells the caller the floor moved.
 */
export function mergeNewestPage(held: InternalMessage[], page: InternalMessage[]): { list: InternalMessage[]; reset: boolean } {
  if (held.length === 0) return { list: bySequence(page), reset: false };
  if (page.length === 0) return { list: held, reset: false };
  const pageLow = Math.min(...page.map((message) => message.sequence));
  const heldHigh = Math.max(...held.map((message) => message.sequence));
  if (pageLow > heldHigh + 1) return { list: bySequence(page), reset: true };
  return { list: mergeById(held, page), reset: false };
}

/**
 * One session's request scope: its id and a signal aborted when the session
 * changes. B-1666: every await re-checks it, so a late answer for room A never
 * lands in room B.
 */
type RoomScope = { id: string; signal: AbortSignal };
const isLive = (scope: RoomScope, current: { current: string | null | undefined }) =>
  !scope.signal.aborted && current.current === scope.id;

type Ref<T> = { current: T };
type LoadState = { sessionId: string | null; promise: Promise<boolean> };
type HeldList = {
  sessionRef: Ref<string | null | undefined>;
  messagesRef: Ref<InternalMessage[]>;
  floorEpochRef: Ref<number>;
  loadRef: Ref<LoadState>;
  setMessages: (update: (current: InternalMessage[]) => InternalMessage[]) => void;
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

/**
 * ADR-238 §6: the room side of a mention deep link. Every read names its
 * session and answers nothing for any other one (qa L3).
 */
function useDeepLinkRoom({ sessionRef, messagesRef, floorEpochRef, loadRef, setMessages }: HeldList): DeepLinkRoom {
  return useMemo<DeepLinkRoom>(() => ({
    whenLoaded: (id) => waitForLoad(loadRef, id),
    fetchMessage: async (id, messageId, signal) => (
      sessionRef.current === id ? getInternalMessage(id, messageId, signal).catch(() => null) : null
    ),
    floor: () => messagesRef.current[0]?.sequence ?? null,
    floorEpoch: () => floorEpochRef.current,
    loadOlder: async (id, beforeSequence, signal) => {
      if (sessionRef.current !== id) return 0;
      const page = await getInternalMessages(id, signal, { beforeSequence, limit: OLDER_PAGE_LIMIT }).catch(() => []);
      const older = page.filter((message) => message.sequence < beforeSequence);
      if (signal.aborted || sessionRef.current !== id || older.length === 0) return 0;
      messagesRef.current = mergeById(messagesRef.current, older);
      setMessages((current) => mergeById(current, older));
      return older.length;
    },
  }), [floorEpochRef, loadRef, messagesRef, sessionRef, setMessages]);
}

type RoomLoad = {
  setRoom: (room: InternalRoom | null) => void;
  setMessages: (messages: InternalMessage[]) => void;
  sessionRef: Ref<string | null | undefined>;
  controllerRef: Ref<AbortController | null>;
  messagesRef: Ref<InternalMessage[]>;
  loadRef: Ref<LoadState>;
};

/** Loads the room and its newest page on each session change; settles `loadRef` for deep links. */
function useRoomLoad(sessionId: string | null | undefined, enabled: boolean, r: RoomLoad) {
  const { setRoom, setMessages, sessionRef, controllerRef, messagesRef, loadRef } = r;
  useEffect(() => {
    sessionRef.current = sessionId;
    const controller = new AbortController();
    controllerRef.current = controller;
    setRoom(null); setMessages([]); messagesRef.current = [];
    let settle: (loaded: boolean) => void = () => undefined;
    loadRef.current = { sessionId: sessionId ?? null, promise: new Promise<boolean>((resolve) => { settle = resolve; }) };
    if (!enabled || !sessionId) { settle(false); return () => controller.abort(); }
    // The timeline shows team messages inline, so a member's history loads
    // with the room instead of waiting for the realtime snapshot.
    void getInternalRoom(sessionId, controller.signal).then(async (next) => {
      if (!next || controller.signal.aborted) { settle(false); return; }
      setRoom(next); setInternalMentionCount(sessionId, next.unreadMentionCount);
      const page = await getInternalMessages(sessionId, controller.signal).catch(() => []);
      if (!controller.signal.aborted) { messagesRef.current = bySequence(page); setMessages(messagesRef.current); }
      settle(!controller.signal.aborted);
    }).catch(() => settle(false));
    return () => { controller.abort(); settle(false); };
  }, [controllerRef, enabled, loadRef, messagesRef, sessionId, sessionRef, setMessages, setRoom]);
}

/** Room state, REST snapshot and realtime frames for one session. */
function useInternalRoom(sessionId: string | null | undefined, enabled: boolean) {
  const [room, setRoom] = useState<InternalRoom | null>(null);
  const [messages, setMessages] = useState<InternalMessage[]>([]);
  const sessionRef = useRef(sessionId);
  const controllerRef = useRef<AbortController | null>(null);
  // ADR-238 §6: the held list read synchronously by the deep-link pager, the
  // floor-reset counter, and the current session's load promise.
  const messagesRef = useRef<InternalMessage[]>([]);
  messagesRef.current = messages;
  const floorEpochRef = useRef(0);
  const loadRef = useRef<LoadState>({ sessionId: null, promise: Promise.resolve(false) });
  useRoomLoad(sessionId, enabled, { setRoom, setMessages, sessionRef, controllerRef, messagesRef, loadRef });
  /** Applies a newest page by merge (M4); a disconnected page resets the floor. */
  const applyNewest = useCallback((page: InternalMessage[]) => {
    const { list, reset } = mergeNewestPage(messagesRef.current, page);
    if (reset) floorEpochRef.current += 1;
    messagesRef.current = list;
    setMessages((current) => mergeNewestPage(current, page).list);
    return list;
  }, []);
  /** The live scope for a request starting now, or null without a session. */
  const scope = useCallback((): RoomScope | null => {
    const id = sessionRef.current;
    const controller = controllerRef.current;
    return id && controller && !controller.signal.aborted ? { id, signal: controller.signal } : null;
  }, []);
  const live = useCallback((current: RoomScope) => isLive(current, sessionRef), []);
  const snapshot = useCallback(async () => {
    const current = scope();
    if (!current) return;
    const [nextRoom, nextMessages] = await Promise.all([
      getInternalRoom(current.id, current.signal), getInternalMessages(current.id, current.signal),
    ]).catch(() => [null, []] as const);
    if (!nextRoom || !live(current)) return;
    setRoom(nextRoom); applyNewest([...nextMessages]);
    setInternalMentionCount(current.id, nextRoom.unreadMentionCount);
  }, [applyNewest, live, scope]);
  const onFrame = useCallback((frame: InternalChatFrame) => {
    if (!sessionId) return;
    if (frame.type === 'internal-chat.message.created') setMessages((current) => upsert(current, frame.message));
    if (frame.type === 'internal-chat.mention-state.changed') setInternalMentionCount(sessionId, frame.unreadMentionCount);
    if (frame.type === 'internal-chat.membership_revoked') {
      clearInternalSessionChatState(sessionId); setRoom(null); setMessages([]);
    }
  }, [sessionId]);
  // Connect only while this user holds a room; non-members never open a socket.
  useInternalSessionChatRealtime({ sessionId, enabled: enabled && room !== null, onFrame, onSnapshot: snapshot });
  const deepLink = useDeepLinkRoom({ sessionRef, messagesRef, floorEpochRef, loadRef, setMessages });
  return { room, setRoom, messages, setMessages, scope, live, applyNewest, deepLink };
}

type Options = {
  sessionId: string | null | undefined;
  /** The server capability (ADR-187 §4); off means no request and no UI at all. */
  enabled: boolean;
};

/** Everything the composer, toolbar and timeline need from one session's team room. */
export type InternalSessionChatController = {
  sessionId: string;
  room: InternalRoom | null;
  members: InternalMember[];
  messages: InternalMessage[];
  /** True while the main composer writes to the team instead of the model. */
  active: boolean;
  draft: string;
  setDraft: (value: string) => void;
  /** The caller may post (a room member that is not a viewer). */
  isWriter: boolean;
  sending: boolean;
  error: string | null;
  /** Room creation was refused; the creator may re-activate it. */
  createFailed: boolean;
  showMembers: boolean;
  setShowMembers: (value: boolean | ((previous: boolean) => boolean)) => void;
  toggle: () => void;
  exit: () => void;
  send: () => Promise<void>;
  reactivate: () => Promise<void>;
  markRead: () => Promise<void>;
  onRoomChange: (room: InternalRoom | null) => void;
  /** ADR-238 §6: the room side of a mention deep link (load wait, lookup, paging). */
  deepLink: DeepLinkRoom;
};

type InternalRoomState = ReturnType<typeof useInternalRoom>;
type TFn = ReturnType<typeof useTranslation>['t'];

/** Composer-side state of the team mode; reset whenever the session changes. */
function useTeamComposerState(sessionId: string | null | undefined, room: InternalRoom | null) {
  const [active, setActive] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showMembers, setShowMembers] = useState(false);
  const [createFailed, setCreateFailed] = useState(false);
  useEffect(() => {
    setActive(false); setDraft(''); setError(null); setSending(false);
    setShowMembers(false); setCreateFailed(false);
  }, [sessionId]);
  // A revoked membership drops the room; the members panel cannot stay open on it.
  useEffect(() => { if (!room) setShowMembers(false); }, [room]);
  return {
    active, setActive, draft, setDraft, sending, setSending, error, setError,
    showMembers, setShowMembers, createFailed, setCreateFailed,
  };
}

type ComposerState = ReturnType<typeof useTeamComposerState>;

/**
 * Room lifecycle: create on first use, mark read, re-activate a moved room.
 * B-1666: each handler pins the room it started for and drops a late answer.
 */
function useRoomActions(roomState: InternalRoomState, ui: ComposerState, selfId: number, t: TFn) {
  const { room, setRoom, scope, live, applyNewest } = roomState;
  const { setError, setCreateFailed, setShowMembers } = ui;
  const openRoom = useCallback(async () => {
    const current = scope();
    if (room || !current) return;
    const next = await createInternalRoom(current.id, current.signal).catch(() => null);
    if (!live(current)) return;
    if (!next) { setError(t('internalChat.createFailed')); setCreateFailed(true); return; }
    setCreateFailed(false);
    setRoom(next); setInternalMentionCount(current.id, next.unreadMentionCount);
  }, [live, room, scope, setCreateFailed, setError, setRoom, t]);

  const markRead = useCallback(async () => {
    const current = scope();
    if (!current) return;
    const page = await getInternalMessages(current.id, current.signal).catch(() => []);
    if (!live(current)) return;
    const merged = applyNewest(page);
    const highest = merged.reduce((max, message) => Math.max(max, message.sequence), 0);
    const read = highest > 0 && await markInternalRead(current.id, highest, current.signal).catch(() => false);
    if (read && live(current)) setInternalMentionCount(current.id, 0);
  }, [applyNewest, live, scope]);

  // A moved session's room needs its creator to re-activate it; the server alone
  // decides who that is, so a refusal is just shown. Others are re-added after.
  const reactivate = useCallback(async () => {
    const current = scope();
    if (!current || !Number.isSafeInteger(selfId)) return;
    setError(null);
    const next = await revalidateInternalRoom(current.id, [{ userId: selfId, role: 'owner' }], current.signal).catch(() => null);
    if (!live(current)) return;
    if (!next) { setError(t('internalChat.reactivateFailed')); return; }
    setCreateFailed(false); setShowMembers(true);
    setRoom(next); setInternalMentionCount(current.id, next.unreadMentionCount);
  }, [live, scope, selfId, setCreateFailed, setError, setRoom, setShowMembers, t]);
  return { openRoom, markRead, reactivate };
}

/** Posts the team draft to the room endpoint only (ADR-238 §1: the server resolves mentions). */
function useTeamSend(roomState: InternalRoomState, ui: ComposerState, isWriter: boolean, t: TFn) {
  const { scope, live, setMessages } = roomState;
  const { draft, setDraft, sending, setSending, setError } = ui;
  return useCallback(async () => {
    const body = draft.trim();
    const current = scope();
    if (!body || !isWriter || sending || !current) return;
    setSending(true); setError(null);
    const created = await sendInternalMessage(current.id, body, current.signal).catch(() => null);
    if (!live(current)) return;
    setSending(false);
    if (!created) { setError(t('internalChat.sendFailed')); return; }
    setMessages((existing) => upsert(existing, created)); setDraft('');
  }, [draft, isWriter, live, scope, sending, setDraft, setError, setMessages, setSending, t]);
}

/**
 * ADR-187 team room as a composer mode. Returns null while the capability is
 * off or there is no session: no button, no socket, no request. Sending goes
 * to the room endpoint only; nothing here can reach the provider.
 */
export function useInternalSessionChat({ sessionId, enabled }: Options): InternalSessionChatController | null {
  const { t } = useTranslation('chat');
  const auth = useOptionalAuth();
  const roomState = useInternalRoom(sessionId, enabled);
  const { room, setRoom, messages, deepLink } = roomState;
  const ui = useTeamComposerState(sessionId, room);
  const { active, setActive, setError, setShowMembers } = ui;

  const members = useMemo(() => room?.members ?? [], [room]);
  const selfId = Number(auth?.user?.id);
  const isWriter = members.some((member) => String(member.userId) === String(auth?.user?.id) && member.role !== 'viewer');

  const onRoomChange = useCallback((next: InternalRoom | null) => {
    setRoom(next);
    if (next && sessionId) setInternalMentionCount(sessionId, next.unreadMentionCount);
  }, [sessionId, setRoom]);
  const { openRoom, markRead, reactivate } = useRoomActions(roomState, ui, selfId, t);
  const send = useTeamSend(roomState, ui, isWriter, t);

  const toggle = useCallback(() => {
    if (active) { setActive(false); return; }
    setActive(true); setError(null);
    if (room) void markRead(); else void openRoom();
  }, [active, markRead, openRoom, room, setActive, setError]);
  const exit = useCallback(() => { setActive(false); setShowMembers(false); }, [setActive, setShowMembers]);

  if (!sessionId || !enabled) return null;
  return {
    sessionId, room, members, messages, active, draft: ui.draft, setDraft: ui.setDraft, isWriter, sending: ui.sending,
    error: ui.error, createFailed: ui.createFailed, showMembers: ui.showMembers, setShowMembers,
    toggle, exit, send, reactivate, markRead, onRoomChange, deepLink,
  };
}
