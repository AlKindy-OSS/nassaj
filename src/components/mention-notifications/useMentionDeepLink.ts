import { useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { useLocation, useNavigate, type Location } from 'react-router-dom';

import type { InternalMessage } from '../internal-session-chat/internalSessionChatApi';

import { parseServerTime } from '../internal-session-chat/serverTime';

/** The team room side of a deep link (implemented by `useInternalSessionChat`). */
export type DeepLinkRoom = {
  /** Resolves once this session's room and newest page loaded; false = no room. */
  whenLoaded: (sessionId: string) => Promise<boolean>;
  /** The message by id in this session's room; null on any miss (uniform 404). */
  fetchMessage: (sessionId: string, messageId: string, signal: AbortSignal) => Promise<InternalMessage | null>;
  /** Lowest loaded team sequence (`floorSequence`), null while the list is empty. */
  floor: () => number | null;
  /** Advances whenever a snapshot replaced the list and reset the floor. */
  floorEpoch: () => number;
  /** Merges the page below `beforeSequence`; resolves to the number of messages added (0 for another session). */
  loadOlder: (sessionId: string, beforeSequence: number, signal: AbortSignal) => Promise<number>;
};

/** `busy`: a load was refused for now (one in flight, error retry window); older history still exists. */
export type RevealResult = 'revealed' | 'exhausted' | 'busy';

/** The chat history side (implemented by `useChatSessionState`). */
export type DeepLinkHistory = {
  epoch: () => number;
  /** Timestamp (ms) of the first visible chat message, null when none. */
  firstVisibleMs: () => number | null;
  /** Chat history older than the visible window exists (loaded-but-hidden or unloaded). */
  olderHidden: () => boolean;
  /** Reveals one more page, loading from the server only when needed. */
  revealOlder: () => Promise<RevealResult>;
};

export type DeepLinkFailure = 'gone' | 'tooOld';

type Options = {
  sessionId: string | null;
  /** `internalSessionChat.notifications` capability. */
  enabled: boolean;
  /** The selected session's history finished its initial load. */
  ready: boolean;
  room: DeepLinkRoom | null;
  history: DeepLinkHistory;
  scrollContainerRef: RefObject<HTMLElement | null>;
  searchScrollActiveRef: MutableRefObject<boolean>;
  searchScrollTimeoutRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  /** Called on a failure so the notifications panel refetches. */
  onFailed?: () => void;
};

const MESSAGE_ID = /^[0-9a-f-]{36}$/;
const TEAM_PAGE_CAP = 50;
const HISTORY_PAGE_CAP = 40;
const BUSY_RETRY_CAP = 20;
const BUSY_RETRY_MS = 300;
const FIND_RETRIES = 15;
const FIND_INTERVAL_MS = 200;
const READY_WAIT_MS = 15_000;

class Stop extends Error {
  constructor(readonly outcome: DeepLinkFailure | 'silent' | 'restart') { super(outcome); }
}

/** One attempt's pinned scope; `opts()` always reads the latest render's options. */
type Attempt = {
  sessionId: string;
  messageId: string;
  signal: AbortSignal;
  opts: () => Options;
};

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const isCurrent = (a: Attempt) => !a.signal.aborted && a.opts().sessionId === a.sessionId;
const check = (a: Attempt) => { if (!isCurrent(a)) throw new Stop('silent'); };

function routeSessionId(pathname: string): string | null {
  const match = /^\/session\/([^/?#]+)\/?$/.exec(pathname);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

const prefersReducedMotion = () =>
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Keeps `mention-target` on the bubble until focus leaves it. */
function highlightUntilBlur(element: HTMLElement) {
  element.classList.add('mention-target');
  const onFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && element.contains(event.relatedTarget)) return;
    element.classList.remove('mention-target');
    element.removeEventListener('focusout', onFocusOut);
  };
  element.addEventListener('focusout', onFocusOut);
  if (!prefersReducedMotion()) {
    element.classList.add('search-highlight-flash');
    setTimeout(() => element.classList.remove('search-highlight-flash'), 4000);
  }
}

async function waitReady(a: Attempt) {
  const deadline = Date.now() + READY_WAIT_MS;
  while (!a.opts().ready) {
    check(a);
    if (Date.now() > deadline) throw new Stop('gone');
    await sleep(100);
  }
}

/** Step 3: team messages back with beforeSequence until the floor reaches the target (cap 50). */
async function pageTeam(a: Attempt, room: DeepLinkRoom, target: InternalMessage) {
  let pages = 0;
  let floorEpoch = room.floorEpoch();
  for (let floor = room.floor(); floor !== null && floor > target.sequence; floor = room.floor()) {
    if (room.floorEpoch() !== floorEpoch) { floorEpoch = room.floorEpoch(); continue; }
    if (pages >= TEAM_PAGE_CAP) throw new Stop('tooOld');
    pages += 1;
    const added = await room.loadOlder(a.sessionId, floor, a.signal);
    check(a);
    if (added === 0 && room.floorEpoch() === floorEpoch) return;
  }
}

/** One history step; a busy pager is waited on and retried, never reported as gone (qa M3). */
async function revealStep(a: Attempt, busy: { count: number }): Promise<boolean> {
  const result = await a.opts().history.revealOlder();
  check(a);
  if (result !== 'busy') return result === 'revealed';
  busy.count += 1;
  if (busy.count > BUSY_RETRY_CAP) throw new Stop('tooOld');
  await sleep(BUSY_RETRY_MS);
  check(a);
  return true;
}

/** Step 4: page chat history back until the first visible timestamp is ≤ the target (cap 40). */
async function pageHistory(a: Attempt, target: InternalMessage, epoch: number) {
  const targetMs = parseServerTime(target.createdAt);
  const busy = { count: 0 };
  let pages = 0;
  for (;;) {
    const { history } = a.opts();
    if (history.epoch() !== epoch) throw new Stop('restart');
    const first = history.firstVisibleMs();
    if (!history.olderHidden() || first === null || Number.isNaN(targetMs) || first <= targetMs) return;
    if (pages >= HISTORY_PAGE_CAP) throw new Stop('tooOld');
    const before = busy.count;
    if (!await revealStep(a, busy)) return;
    if (busy.count === before) pages += 1;
  }
}

/** Step 5: the rendered bubble, with the search path's retry loop (15 × 200 ms). */
function findTarget(a: Attempt): Promise<HTMLElement> {
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(a.messageId) : a.messageId;
  const selector = `[data-internal-message-id="${escaped}"]`;
  return new Promise<HTMLElement>((resolve, reject) => {
    const attempt = (left: number) => {
      const { searchScrollTimeoutRef, scrollContainerRef } = a.opts();
      searchScrollTimeoutRef.current = null;
      if (!isCurrent(a)) { reject(new Stop('silent')); return; }
      const element = scrollContainerRef.current?.querySelector<HTMLElement>(selector);
      if (element) { resolve(element); return; }
      if (left <= 0) { reject(new Stop('gone')); return; }
      searchScrollTimeoutRef.current = setTimeout(() => attempt(left - 1), FIND_INTERVAL_MS);
    };
    attempt(FIND_RETRIES);
  });
}

/** Steps 2–5 for one history epoch. */
async function resolveOnce(a: Attempt, room: DeepLinkRoom, epoch: number) {
  const loaded = await room.whenLoaded(a.sessionId);
  check(a);
  if (!loaded) throw new Stop('gone');
  const target = await room.fetchMessage(a.sessionId, a.messageId, a.signal);
  check(a);
  if (!target) throw new Stop('gone');
  // M3: only now — the session-change reset in useChatSessionState clears it.
  a.opts().searchScrollActiveRef.current = true;
  await pageTeam(a, room, target);
  await pageHistory(a, target, epoch);
  return findTarget(a);
}

/** Resolves the target element; an epoch change restarts once from step 2. */
async function locateTarget(a: Attempt): Promise<HTMLElement> {
  await waitReady(a);
  check(a);
  const room = a.opts().room;
  if (!room) throw new Stop('gone');
  try {
    return await resolveOnce(a, room, a.opts().history.epoch());
  } catch (error) {
    if (!(error instanceof Stop) || error.outcome !== 'restart') throw error;
  }
  try {
    return await resolveOnce(a, room, a.opts().history.epoch());
  } catch (again) {
    throw again instanceof Stop && again.outcome === 'restart' ? new Stop('gone') : again;
  }
}

/** Step 6: scroll, focus and highlight the bubble. */
function presentTarget(element: HTMLElement) {
  element.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  element.focus({ preventScroll: true });
  highlightUntilBlur(element);
}

/** Runs one attempt to its end: present the target, or report the failure. Step 7 drops `im`. */
function runAttempt(a: Attempt, finish: () => void, fail: (failure: DeepLinkFailure) => void) {
  locateTarget(a).then((element) => {
    presentTarget(element);
    a.opts().searchScrollActiveRef.current = false;
    finish();
  }).catch((error: unknown) => {
    const outcome = error instanceof Stop ? error.outcome : 'gone';
    if (outcome === 'silent' || !isCurrent(a)) return;
    a.opts().searchScrollActiveRef.current = false;
    fail(outcome === 'tooOld' ? 'tooOld' : 'gone');
    a.opts().onFailed?.();
  });
}

/** Cancels the attempt's retry timer; a same-session re-target lowers the scroll suppression. */
function cleanupAttempt(a: Attempt) {
  const { searchScrollTimeoutRef, searchScrollActiveRef, sessionId } = a.opts();
  if (searchScrollTimeoutRef.current) { clearTimeout(searchScrollTimeoutRef.current); searchScrollTimeoutRef.current = null; }
  // A session switch is reset by useChatSessionState.
  if (sessionId === a.sessionId) searchScrollActiveRef.current = false;
}

/**
 * ADR-238 §6: resolves `/session/<id>?im=<messageId>`. Keyed on
 * (sessionId, im, location.key): a second notification for the open session
 * changes the key and starts a fresh attempt; the cleanup aborts the previous
 * one and clears its retry timer. Never remounts anything (one `/*` route).
 */
export function useMentionDeepLink(options: Options) {
  const location = useLocation();
  const navigate = useNavigate();
  const [failure, setFailure] = useState<DeepLinkFailure | null>(null);
  const statusRef = useRef<HTMLDivElement | null>(null);
  const latest = useRef({ options, location });
  latest.current = { options, location };

  const im = new URLSearchParams(location.search).get('im');
  const urlSession = routeSessionId(location.pathname);
  const { sessionId, enabled } = options;
  const hasRoom = options.room !== null;

  useEffect(() => { setFailure(null); }, [sessionId]);
  useEffect(() => { if (failure) statusRef.current?.focus(); }, [failure]);

  /** Drops `im` from the URL it was read from, keeping every other parameter. */
  const dropIm = useCallback((from: Location) => {
    const params = new URLSearchParams(from.search);
    params.delete('im');
    const search = params.toString();
    navigate({ pathname: from.pathname, search: search ? `?${search}` : '', hash: from.hash }, { replace: true });
  }, [navigate]);

  useEffect(() => {
    if (!enabled || !im || !sessionId || !hasRoom || urlSession !== sessionId) return undefined;
    const from = latest.current.location;
    if (!MESSAGE_ID.test(im)) { dropIm(from); return undefined; }
    const controller = new AbortController();
    const a: Attempt = { sessionId, messageId: im, signal: controller.signal, opts: () => latest.current.options };
    setFailure(null);
    runAttempt(a, () => dropIm(from), (next) => { setFailure(next); dropIm(from); });
    return () => { controller.abort(); cleanupAttempt(a); };
  // location.key: a second click on the same session restarts the attempt.
  }, [dropIm, enabled, hasRoom, im, location.key, sessionId, urlSession]);

  const dismiss = useCallback(() => setFailure(null), []);
  return { failure, dismiss, statusRef };
}
