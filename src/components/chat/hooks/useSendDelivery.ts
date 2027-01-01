/**
 * B-2278 — everything between pressing send and knowing where the text ended up.
 *
 * One place for the composer to ask: is a send of this conversation in flight, may this
 * press wait for the running reply, did the server refuse the message, and which line to
 * show. The rules live in keyedLock, useWaitingSend and useUnprovenSteer.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import { harnessCapabilitiesOf } from '../../../../shared/harness-capabilities.contract';
import { isNewDraftKey, readDraftSending } from '../drafts/draftStore';
import type { ChatFile } from '../types/types';
import { getOutboxAccountEpoch, getOutboxSnapshot, subscribeOutbox } from '../utils/messageOutbox';
import { readSent } from '../utils/refusedSends';
import { readServerErrorCode } from '../utils/serverErrorMessage';
import { hasDirectSend, wasResent } from '../utils/unansweredSend';

import { KeyedLock, useKeyedLock } from './keyedLock';
import type { PeerSubmit, SteerContext } from './useSteerResend';
import { useUnprovenSteer } from './useUnprovenSteer';
import { useWaitingSend } from './useWaitingSend';

/** The status line under the composer; `waiting` is a B-2270 peer wait. */
export type SendStatus = 'waiting' | 'queued' | 'sending' | 'cancelled';

/** What a send may take besides its upload: model change and outbox save, 10 s each, and some slack. */
export const MAX_SEND_STEPS_MS = 30_000;

/** Normal sends being prepared. Page-wide, so a remounted composer still sees them. */
const preparing = new KeyedLock();

/** A send of this draft is on its way: the draft stays with its conversation. */
export const isSendInFlight = (key: string): boolean => preparing.isHeld(key) || hasDirectSend(key) || readDraftSending(key) !== null;

type Args = {
  context?: SteerContext;
  draftKey: string | null;
  currentDraftKey: () => string | null;
  sessionId: string | null;
  userId?: number;
  provider: string;
  input: string;
  inputRef: MutableRefObject<string>;
  setInput: (text: string) => void;
  images: File[];
  setImages: Dispatch<SetStateAction<File[]>>;
  files: File[];
  setFiles: Dispatch<SetStateAction<File[]>>;
  isRunActive: boolean;
  steerAvailable: boolean;
  autoSteerRef: MutableRefObject<boolean>;
  submit: (send?: PeerSubmit) => Promise<void> | undefined;
  requestStatus?: (sessionId: string) => void;
  verify?: Parameters<typeof useUnprovenSteer>[0]['verify'];
  onUnproven?: Parameters<typeof useUnprovenSteer>[0]['onUnproven'];
  /** False for text that must never leave by itself (a person note, shell mode, a read-only project). */
  mayWait: () => boolean;
  /** The message that is starting this new conversation, if one is. */
  firstSendId: () => string | null;
};

type BusyFrame = { busyBy?: unknown; peerRelayTurn?: unknown; stuck?: unknown };

/** A reply refused this message and will end by itself; another member's stuck one keeps its notice, with Stop. */
function isWorthWaiting(frame: BusyFrame, userId: number | undefined): boolean {
  if (readServerErrorCode(frame as Record<string, unknown>) !== 'session_busy') return false;
  return frame.stuck !== true || frame.peerRelayTurn === true || typeof frame.busyBy !== 'number' || frame.busyBy === userId;
}

/** Whether this text may go out by itself once the running reply allows it. */
function mayLeaveAlone(text: string, { context, provider, steerAvailable, mayWait }: Args, isOptedOut: boolean): boolean {
  const plain = text.trim().toLowerCase();
  return Boolean(context && context.memberSteer !== 'refused')
    && harnessCapabilitiesOf(provider)?.steer.midTurn === 'native'
    && !plain.startsWith('/') && plain !== 'help' && !(steerAvailable && isOptedOut) && mayWait();
}

/**
 * What a refused message brings back to the composer; null when the composer holds something
 * newer or the attachments are gone, and the outbox card stays the recoverable copy.
 */
function refusedContent(args: Args, clientMsgId?: string): { images: File[]; files: File[] } | null {
  if (args.inputRef.current.trim() || args.images.length + args.files.length > 0) return null;
  const sent = clientMsgId ? readSent(clientMsgId) : null;
  if (sent) return sent.draftKey === args.currentDraftKey() || isNewDraftKey(sent.draftKey) ? sent : null;
  const entry = getOutboxSnapshot().find(({ id }) => id === clientMsgId);
  if (entry && (entry.imageNames.length > 0 || entry.fileCount)) return null;
  return { images: args.images, files: args.files };
}

type WaitStart = ReturnType<typeof useWaitingSend>['start'];

/** The two ways a wait begins: a press the reply cannot take now, and a busy refusal. */
function useReplyWait(latest: MutableRefObject<Args>, start: WaitStart, optOut: MutableRefObject<boolean>) {
  /** True when this press waits for the running reply instead of giving the hint. */
  const waitForReply = useCallback(() => {
    const { inputRef, images, files, firstSendId } = latest.current;
    return mayLeaveAlone(inputRef.current, latest.current, optOut.current)
      && start({ input: inputRef.current, images, files, firstSendId: firstSendId() });
  }, [latest, optOut, start]);

  /** The server refused this message before anything ran. False: its card must stay. `waiting`: it goes out by itself. */
  const restoreRejectedSend = useCallback((text: string, clientMsgId?: string, frame?: unknown): boolean | 'waiting' => {
    const now = latest.current;
    const content = refusedContent(now, clientMsgId);
    if (!content) return false;
    now.setInput(text);
    now.setImages(content.images);
    now.setFiles(content.files);
    // Its first copy may still arrive and run; a wait would send the same words under a new id.
    const mayWait = clientMsgId && !wasResent(clientMsgId) && frame && isWorthWaiting(frame, now.userId) && mayLeaveAlone(text, now, optOut.current);
    const isWaiting = mayWait && start({ input: text, images: content.images, files: content.files,
      refusedId: clientMsgId, after: frame, isPeerReply: (frame as BusyFrame).peerRelayTurn === true });
    return isWaiting ? 'waiting' : true;
  }, [latest, optOut, start]);
  return { waitForReply, restoreRejectedSend };
}

export function useSendDelivery(args: Args) {
  const { context, draftKey, provider } = args;
  const latest = useRef(args);
  latest.current = args;
  const [steerLock] = useState(() => new KeyedLock());
  /** Set by the auto prefix: the user removed «/steer» from this draft by hand. */
  const steerOptOutRef = useRef(false);
  const preparingHere = useKeyedLock(preparing, draftKey);
  const steering = useKeyedLock(steerLock, draftKey);
  const { isChecking, blocks } = useUnprovenSteer({
    draftKey, provider, controlEvents: context?.controlEvents, verify: args.verify, onUnproven: args.onUnproven,
    isOwned: steerLock.isHeld,
  });
  const steer = useCallback(() => {
    latest.current.autoSteerRef.current = true;
    void latest.current.submit();
  }, []);
  const requestStatus = useCallback((id: string) => latest.current.requestStatus?.(id), []);
  const { status: waitingStatus, start, cancel: cancelWaiting } = useWaitingSend({ ...args, steer, requestStatus });
  const { waitForReply, restoreRejectedSend } = useReplyWait(latest, start, steerOptOutRef);

  /** This press would send again what is already on its way; that is shown, never silent. */
  const isAlreadyLeaving = useCallback((key: string | null, text: string): boolean => {
    if (!steerLock.isHeld(key) && !blocks(key, text)) return false;
    steerLock.show(key);
    return true;
  }, [blocks, steerLock]);

  const isShown = preparingHere.shown || steering.shown || isChecking;
  const status: SendStatus | null = waitingStatus === 'queued' ? 'queued' : isShown ? 'sending' : waitingStatus;
  return {
    steerLock, preparing, isSubmitSealed: preparingHere.held, steerOptOutRef, status,
    waitForReply, cancelWaiting, restoreRejectedSend, isAlreadyLeaving,
  };
}


/** An upload may be reused only for this exact failed local save. */
export type SaveAttempt = {
  clientMsgId: string;
  uploadedImages: unknown[];
  uploadedFiles: ChatFile[];
  direct: boolean;
  intent: string;
};

type RecoveryContext = {
  scope: string;
  input: string;
  images: File[];
  files: File[];
  submit: (attempt: SaveAttempt) => void;
  allowed: () => boolean;
  /** The text as last set is still the rendered `input`. */
  isUnedited: () => boolean;
  readIntent: () => string;
};

/** Buttons are single-use, and stale closures cannot recover a different draft or account. */
export function useSaveRecovery({ scope, input, images, files, submit, allowed, isUnedited, readIntent }: RecoveryContext) {
  const epoch = getOutboxAccountEpoch();
  const identity = useMemo(() => ({ scope, input, images, files, epoch }), [scope, input, images, files, epoch]);
  const current = useRef<typeof identity | null>(null);
  const [failed, setFailed] = useState<{ identity: typeof identity | null; error: string; attempt: SaveAttempt } | null>(null);
  const pending = useRef<SaveAttempt | null>(null);

  useLayoutEffect(() => {
    current.current = identity;
    return () => { current.current = null; pending.current = null; };
  }, [identity]);
  useLayoutEffect(() => {
    if (!failed) return;
    // The draft came back to the composer in the same update; the buttons belong to it as it is now.
    if (!failed.identity) {
      pending.current = failed.attempt;
      setFailed({ ...failed, identity });
      return;
    }
    const invalidate = () => {
      if (failed.identity !== identity || epoch !== getOutboxAccountEpoch()) {
        pending.current = null;
        setFailed(null);
      }
    };
    invalidate();
    return subscribeOutbox(invalidate);
  }, [failed, identity, epoch]);

  const identityChange = useRef(0);
  useLayoutEffect(() => {
    const invalidate = () => { identityChange.current += 1; pending.current = null; setFailed(null); };
    window.addEventListener('auth:identity-changing', invalidate);
    return () => window.removeEventListener('auth:identity-changing', invalidate);
  }, []);
  const generation = identityChange.current;
  const sameAccount = () => epoch === getOutboxAccountEpoch() && generation === identityChange.current;
  /** The conversation, account and settings of this send are unchanged, whatever was typed since (B-2290). */
  const isInPlace = (attempt: SaveAttempt) => current.current?.scope === scope && sameAccount()
    && allowed() && attempt.intent === readIntent();
  const isCurrent = (attempt: SaveAttempt) => current.current === identity && isUnedited() && isInPlace(attempt);
  /** Call it once the draft is back in the composer, unchanged. */
  const offer = (error: string, attempt: SaveAttempt) => {
    if (isInPlace(attempt)) setFailed({ identity: null, error, attempt });
  };
  const take = () => {
    if (!pending.current) return null;
    const attempt = pending.current;
    pending.current = null;
    setFailed(null);
    return isCurrent(attempt) ? attempt : null;
  };
  const resume = (direct: boolean) => {
    if (!failed || failed.attempt !== pending.current) return;
    const attempt = take();
    if (attempt) submit({ ...attempt, direct });
  };
  const visible = failed?.identity === identity;
  return {
    epoch, sameAccount, isCurrent, isInPlace, readIntent, offer, take, error: visible ? failed.error : null,
    actions: visible ? { retry: () => resume(false), sendDirect: () => resume(true) } : null,
  };
}
