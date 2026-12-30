/**
 * B-2278 — a message the running reply cannot take yet.
 *
 * Pressed while a reply is still starting, or refused `session_busy` by a reply this page
 * did not know of (a peer wake-up, another member's), the text stays in the composer with a visible line
 * and goes out by itself exactly once: as a steer when the reply can take it (the server
 * then applies B-2239 and B-2270 as for any steer), or as a normal message when the reply
 * ends naturally first. Editing it, Cancel, Stop, a failed or stopped reply, another
 * conversation or account, a lost connection, and a member's reply that he turns out not to
 * be allowed to steer (B-2292) all end the wait and leave the text.
 */
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';

import { isTurnEndingEvent, type ControlEventLogLike } from '../../session-steer/useSessionSteer';
import { createClientMsgId } from '../utils/messageOutbox';
import { isReservedSteerCommand, stripSteerPrefix, withSteerPrefix } from '../utils/steerCommand';

import type { PeerSubmit, SteerContext } from './useSteerResend';

/** Pause before the n-th automatic try after repeated busy answers. */
const RETRY_PAUSES_MS = [0, 2_000, 5_000, 10_000, 20_000];
/** While no reply is known to run, the server is asked again this often, this many times. */
const STATUS_POLL_MS = 5_000;
const MAX_STATUS_POLLS = 12;
const CANCELLED_NOTE_MS = 6_000;
const MAX_TRACKED_TRIES = 20;

type Draft = { input: string; images: File[]; files: File[] };

export type WaitingStart = Draft & {
  /** The conversation's own first message, when it has no session id yet. */
  firstSendId?: string | null;
  /** The id of the message just refused as busy; its tries are counted on. */
  refusedId?: string;
  /** The log entry to read on from; default: the newest. */
  after?: unknown;
  /** B-2270: a peer reply's end counts only when the server names it. */
  provenOnly?: boolean;
};

type Waiting = Draft & PeerSubmit & {
  draftKey: string;
  sessionId: string | null;
  firstSendId: string | null;
  userId: number;
  epoch: number;
  cursor: number;
  liveAt: number;
  endedAt: number;
  provenOnly: boolean;
  tries: number;
  notBefore: number;
  /** The restored text has reached the screen; a store update can render once before it does. */
  landed: boolean;
  submitting: boolean;
};

type Args = {
  context?: SteerContext;
  draftKey: string | null;
  sessionId: string | null;
  userId?: number;
  input: string;
  /** The composer's text as last set, ahead of the render. */
  inputRef: { readonly current: string };
  images: File[];
  files: File[];
  isRunActive: boolean;
  steerAvailable: boolean;
  setInput: (text: string) => void;
  /** Sends the prefixed text on screen as an automatic steer. */
  steer: () => void;
  submit: (send: PeerSubmit) => Promise<void> | undefined;
  /** Asks the server whether a reply runs; its answer arrives as `session-status`. */
  requestStatus: (sessionId: string) => void;
};

type LogFrame = Parameters<typeof isTurnEndingEvent>[0] & {
  newSessionId?: string; clientMsgId?: string; steerTurnId?: string;
  aborted?: boolean; success?: boolean; exitCode?: number;
};

/** One log entry: the chat's birth, a new reply, or an end that is natural or not. */
function observeEntry(waiting: Waiting, seq: number, frame: LogFrame | null): void {
  if (!frame) return;
  if (frame.kind === 'session_created') {
    if (!waiting.sessionId && frame.newSessionId && frame.clientMsgId === waiting.firstSendId) {
      waiting.sessionId = frame.newSessionId;
    }
    return;
  }
  if (!waiting.sessionId || frame.sessionId !== waiting.sessionId) return;
  if (frame.type === 'steer-turn-state') { waiting.liveAt = seq; return; }
  if (!isTurnEndingEvent(frame)) return;
  const natural = frame.kind === 'complete' && !frame.aborted && !frame.notStarted
    && frame.success !== false && !frame.exitCode;
  if (natural && (!waiting.provenOnly || frame.steerTurnId)) waiting.endedAt = seq;
  else waiting.cancelled = true;
}

function observe(waiting: Waiting, { controlEvents, controlFrames }: SteerContext): void {
  if (controlEvents.droppedBeforeSeq > waiting.cursor) waiting.cancelled = true;
  for (const { seq, frame } of controlEvents.events) {
    if (seq <= waiting.cursor || waiting.cancelled) continue;
    waiting.cursor = seq;
    observeEntry(waiting, seq, frame as LogFrame | null);
  }
  const status = waiting.sessionId ? controlFrames?.get(waiting.sessionId) : undefined;
  if (!status || status.seq <= Math.max(waiting.liveAt, waiting.endedAt)) return;
  const { isProcessing } = status.frame as { isProcessing?: unknown };
  if (isProcessing === true) waiting.liveAt = status.seq;
  else if (isProcessing === false && waiting.provenOnly) waiting.cancelled = true;
  else if (isProcessing === false) waiting.endedAt = status.seq;
}

type ReleaseTools = {
  finish: (waiting: Waiting, note: 'cancelled' | null) => void;
  nextPass: () => void;
  noteTry: (clientMsgId: string, tries: number) => void;
};

/** Sends the waiting text once the reply takes it or has ended; returns the cleanup of a pause. */
function release(waiting: Waiting, args: Args, { finish, nextPass, noteTry }: ReleaseTools): (() => void) | undefined {
  const isPrefixed = isReservedSteerCommand(args.input);
  if (args.steerAvailable) {
    // The next pass, with the prefix on screen, sends it like any steer.
    if (!isPrefixed) { args.setInput(withSteerPrefix(args.input)); return undefined; }
    finish(waiting, null);
    args.steer();
    return undefined;
  }
  if (isPrefixed) { args.setInput(waiting.input); return undefined; }
  if (args.isRunActive || waiting.endedAt <= waiting.liveAt) return undefined;
  const pause = waiting.notBefore - Date.now();
  if (pause > 0) {
    const timer = setTimeout(nextPass, pause);
    return () => clearTimeout(timer);
  }
  // Claim before invoking the normal path, including StrictMode effect replays.
  waiting.submitting = true;
  waiting.clientMsgId = createClientMsgId();
  noteTry(waiting.clientMsgId, waiting.tries);
  void Promise.resolve(args.submit(waiting)).finally(() => finish(waiting, waiting.dispatched ? null : 'cancelled'));
  return undefined;
}

const newestSeq = (log: ControlEventLogLike) => log.events.at(-1)?.seq ?? log.droppedBeforeSeq;

/** The wait as it starts; null when this message must not go out by itself. */
function newWaiting(from: WaitingStart, args: Args, tries: number): Waiting | null {
  const { context, draftKey, sessionId, userId } = args;
  const { input, images, files, firstSendId = null, after, provenOnly = false } = from;
  if (!context?.connected || !draftKey || userId == null || (!sessionId && !firstSendId)
    || tries >= RETRY_PAUSES_MS.length) return null;
  const { controlEvents: log, controlFrames } = context;
  const seenAt = after ? log.events.find(({ frame }) => frame === after)?.seq : undefined;
  const cursor = seenAt ?? newestSeq(log);
  const statusSeq = (sessionId && controlFrames?.get(sessionId)?.seq) || 0;
  return {
    input, images, files, firstSendId, provenOnly, tries, draftKey, sessionId, userId, epoch: context.epoch, cursor,
    liveAt: Math.max(cursor, statusSeq), endedAt: 0, notBefore: Date.now() + RETRY_PAUSES_MS[tries],
    clientMsgId: '', cancelled: false, dispatched: false, submitting: false, landed: false,
  };
}

/** Text or attachments on screen are no longer the ones that wait. */
function isEdited(waiting: Waiting, { input, inputRef, images, files }: Args): boolean {
  // The steer prefix comes and goes with the reply; it is not an edit.
  const unchanged = stripSteerPrefix(input) === waiting.input && images === waiting.images && files === waiting.files;
  waiting.landed ||= unchanged;
  return waiting.landed ? !unchanged : stripSteerPrefix(inputRef.current) !== waiting.input;
}

/** Another conversation, account or connection than the one the wait belongs to. */
function isElsewhere(waiting: Waiting, { context, draftKey, sessionId, userId }: Args): boolean {
  return !context?.connected || context.epoch !== waiting.epoch || userId !== waiting.userId
    || waiting.draftKey !== draftKey || (sessionId !== null && sessionId !== waiting.sessionId);
}

/**
 * Another member's reply runs and this user may not steer it. A send already under way is the
 * server's to answer, and a relayed reply (B-2270) is waited out to its proven end.
 */
const isRefusedByStarter = (waiting: Waiting, { context }: Args): boolean =>
  !waiting.submitting && !waiting.provenOnly && context?.memberSteer === 'refused';

/** The first message of a new chat gave it its id: the wait moves with the draft. */
function followNewChat(waiting: Waiting, draftKey: string | null): boolean {
  if (!draftKey || !waiting.firstSendId || waiting.sessionId !== draftKey) return false;
  waiting.draftKey = draftKey;
  waiting.firstSendId = null;
  return true;
}

/** Asks the server for the reply's state while this page knows of none. */
function useStatusPolling(isPolling: boolean, waitingRef: MutableRefObject<Waiting | null>, argsRef: MutableRefObject<Args>, giveUp: () => void) {
  const ask = useCallback(() => {
    const waiting = waitingRef.current;
    if (!waiting?.sessionId || waiting.submitting) return false;
    argsRef.current.requestStatus(waiting.sessionId);
    return true;
  }, [argsRef, waitingRef]);
  useEffect(() => {
    if (!isPolling) return undefined;
    let polls = 0;
    const poll = () => {
      polls += 1;
      if (polls > MAX_STATUS_POLLS) giveUp();
      else if (!ask()) polls -= 1;
    };
    poll();
    const timer = setInterval(poll, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [ask, giveUp, isPolling]);
}

type Shown = { draftKey: string; status: 'queued' | 'cancelled' };

/** The status line of the wait; the cancelled note goes by itself. */
function useWaitingNote(draftKey: string | null) {
  const [shown, setShown] = useState<Shown | null>(null);
  useEffect(() => {
    if (shown?.status !== 'cancelled') return undefined;
    const timer = setTimeout(() => setShown(null), CANCELLED_NOTE_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return { status: shown && shown.draftKey === draftKey ? shown.status : null, setShown };
}

/** How often each message was tried automatically, by its latest id. */
function useTries() {
  const [tries] = useState(() => new Map<string, number>());
  const next = useCallback((refusedId?: string) => (refusedId ? (tries.get(refusedId) ?? -1) + 1 : 0), [tries]);
  const note = useCallback((clientMsgId: string, count: number) => {
    tries.set(clientMsgId, count);
    if (tries.size > MAX_TRACKED_TRIES) tries.delete(tries.keys().next().value as string);
  }, [tries]);
  return { next, note };
}

export function useWaitingSend(args: Args) {
  const waitingRef = useRef<Waiting | null>(null);
  const argsRef = useRef(args);
  argsRef.current = args;
  const tries = useTries();
  const [, nextPass] = useReducer((count: number) => count + 1, 0);
  const { status, setShown } = useWaitingNote(args.draftKey);

  const finish = useCallback((waiting: Waiting, note: 'cancelled' | null) => {
    if (waitingRef.current !== waiting) return;
    waitingRef.current = null;
    waiting.cancelled = true;
    setShown(note && { draftKey: waiting.draftKey, status: note });
  }, [setShown]);
  const cancel = useCallback(() => {
    const waiting = waitingRef.current;
    if (waiting && !waiting.dispatched) finish(waiting, 'cancelled');
  }, [finish]);
  /** Starts the wait; false when this message must not go out by itself. */
  const start = useCallback((from: WaitingStart): boolean => {
    const waiting = newWaiting(from, argsRef.current, tries.next(from.refusedId));
    if (!waiting) return false;
    waitingRef.current = waiting;
    setShown({ draftKey: waiting.draftKey, status: 'queued' });
    return true;
  }, [setShown, tries]);

  useLayoutEffect(() => () => {
    if (waitingRef.current) waitingRef.current.cancelled = true;
    waitingRef.current = null;
  }, []);
  useLayoutEffect(() => {
    const waiting = waitingRef.current;
    if (!waiting || waiting.dispatched) return;
    if (args.context) observe(waiting, args.context);
    if (followNewChat(waiting, args.draftKey)) setShown({ draftKey: waiting.draftKey, status: 'queued' });
    if ((!waiting.onScreen && isEdited(waiting, args)) || waiting.cancelled
      || isElsewhere(waiting, args) || isRefusedByStarter(waiting, args)) cancel();
  });
  useEffect(() => {
    const waiting = waitingRef.current;
    if (!waiting || waiting.submitting || !waiting.landed) return undefined;
    return release(waiting, args, { finish, nextPass, noteTry: tries.note });
  });

  useStatusPolling(status === 'queued' && !args.isRunActive, waitingRef, argsRef, cancel);
  return { status, start, cancel };
}
