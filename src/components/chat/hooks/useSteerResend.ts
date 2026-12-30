import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { isTurnEndingEvent, type ControlEventLogLike, type ControlFrameMapLike, type MemberSteer, type PeerTurnRefusal } from '../../session-steer/useSessionSteer';
import { isReservedSteerCommand, isSameSteerDraft, stripSteerPrefix } from '../utils/steerCommand';

/** A steer the turn's end refused, as it stood in the composer when it was sent. */
export type RefusedSteer = {
  draftKey: string | null;
  input: string;
  text: string;
  images: File[];
  files: File[];
  expired?: boolean;
};

/** The refusal can overtake the run's end; past this it is another run, not the one that ended. */
const RUN_END_WAIT_MS = 5_000;

export type SteerContext = {
  controlEvents: ControlEventLogLike;
  turnId?: string | null;
  connected: boolean;
  epoch: number;
  /** Latest `session-status` per session, on the same `seq` counter as the log (B-2278). */
  controlFrames?: ControlFrameMapLike;
  /** B-2292: another member's running reply; `refused` = nothing written here may wait for it. */
  memberSteer?: MemberSteer;
};

/** The normal send rechecks this after every asynchronous guard. */
export type PeerSubmit = {
  clientMsgId: string; cancelled: boolean; dispatched: boolean;
  /** Its bubble shows and the composer gave it up: what is typed now is the next message (B-2290). */
  onScreen?: boolean;
};

export type PeerDraft = RefusedSteer & PeerSubmit & {
  sessionId: string;
  turnId: string;
  userId: number;
  epoch: number;
  cursor: number;
  complete: boolean;
  unprovenEnd: boolean;
  submitting: boolean;
};

type PeerFrame = Parameters<typeof isTurnEndingEvent>[0] & {
  turnId?: string; steerTurnId?: string; aborted?: boolean; success?: boolean; exitCode?: number;
};

// Read from the press onwards, including completions that overtook the 409.
// An ambiguous terminal or a newer turn permanently invalidates this draft.
function observePeerTurn(draft: PeerDraft, log: ControlEventLogLike): void {
  if (log.droppedBeforeSeq > draft.cursor) draft.cancelled = true;
  for (const entry of log.events) {
    if (entry.seq <= draft.cursor || draft.cancelled) continue;
    draft.cursor = entry.seq;
    const frame = entry.frame as PeerFrame | null;
    if (frame?.sessionId !== draft.sessionId) continue;
    if (frame.type === 'steer-turn-state' && (draft.complete || frame.turnId !== draft.turnId)) {
      draft.cancelled = true;
    } else if (isTurnEndingEvent(frame)) {
      // Legacy B-2239 can still see a normal end without a marker. It is never proof for a peer wait.
      if (frame.kind !== 'complete' || frame.aborted || frame.notStarted || frame.success === false || frame.exitCode
        || (frame.steerTurnId != null && frame.steerTurnId !== draft.turnId)) draft.cancelled = true;
      else if (frame.steerTurnId === draft.turnId) draft.complete = true;
      else draft.unprovenEnd = true;
    }
  }
}

type UseSteerResendArgs = {
  refused: RefusedSteer | null;
  setRefused: (next: RefusedSteer | null) => void;
  /** Frees the conversation's one-steer-at-a-time lock, held until the refused steer is settled. */
  release: (draftKey: string | null) => void;
  currentDraftKey: () => string | null;
  input: string;
  setInput: (text: string) => void;
  images: File[];
  files: File[];
  isRunActive: boolean;
  steerAvailable: boolean;
  submit: (peer?: PeerSubmit) => Promise<void> | undefined;
  onGiveUp?: (text: string) => void;
  sessionId: string | null;
  userId?: number;
  context?: SteerContext;
};

function usePeerResend({
  context, sessionId, userId, currentDraftKey, input, setInput, images, files, isRunActive, steerAvailable, release, submit,
}: UseSteerResendArgs) {
  const pending = useRef<PeerDraft | null>(null);
  const [shown, setShown] = useState<{ sessionId: string; status: 'waiting' | 'cancelled' } | null>(null);
  const peerSendStatus = shown && shown.sessionId === sessionId ? shown.status : null;
  const finish = useCallback((draft: PeerDraft) => {
    if (pending.current !== draft) return;
    pending.current = null;
    release(draft.draftKey);
    setShown(draft.dispatched ? null : { sessionId: draft.sessionId, status: 'cancelled' });
  }, [release]);
  const cancelPeerSend = useCallback(() => {
    const draft = pending.current;
    if (!draft || draft.dispatched) return;
    draft.cancelled = true;
    if (draft.clientMsgId) finish(draft);
  }, [finish]);
  const track = useCallback((snapshot: RefusedSteer): PeerDraft | null => {
    if (!context?.turnId || !sessionId || userId == null) return null;
    setShown(null);
    pending.current = {
      ...snapshot, sessionId, turnId: context.turnId, userId, epoch: context.epoch,
      cursor: context.controlEvents.events.at(-1)?.seq ?? 0,
      clientMsgId: '', complete: false, unprovenEnd: false, submitting: false, cancelled: !context.connected, dispatched: false,
    };
    return pending.current;
  }, [context, sessionId, userId]);
  /** Settles the send `track` returned; another conversation's send may be tracked by now (B-2278). */
  const settle = useCallback((draft: PeerDraft | null, refusal?: PeerTurnRefusal) => {
    const tracked = draft !== null && pending.current === draft;
    if (!refusal) { if (tracked) pending.current = null; return; }
    if (!tracked) {
      release(refusal.sessionId);
      setShown({ sessionId: refusal.sessionId, status: 'cancelled' });
      return;
    }
    if (draft.cancelled || draft.unprovenEnd || refusal.sessionId !== draft.sessionId || refusal.turnId !== draft.turnId
      || draft.text.startsWith('/') || draft.text.toLowerCase() === 'help') {
      finish(draft);
      return;
    }
    draft.clientMsgId = refusal.clientMsgId;
    setShown({ sessionId: draft.sessionId, status: 'waiting' });
  }, [finish, release]);

  useLayoutEffect(() => () => {
    if (pending.current) pending.current.cancelled = true;
    pending.current = null;
  }, []);

  useLayoutEffect(() => {
    const draft = pending.current;
    if (!draft || draft.dispatched) return;
    if (context) observePeerTurn(draft, context.controlEvents);
    // Claude and Codex close steering before complete. Only that automatic removal
    // of the prefix is harmless. Removing it by hand while steering is open cancels.
    const stripped = !steerAvailable && (!context?.turnId || context.turnId === draft.turnId)
      && input === stripSteerPrefix(draft.input);
    if (draft.cancelled || (draft.unprovenEnd && draft.clientMsgId)
      || !context?.connected || context.epoch !== draft.epoch || userId !== draft.userId
      || sessionId !== draft.sessionId || currentDraftKey() !== draft.draftKey
      || (!draft.onScreen && ((input !== draft.input && !stripped) || files !== draft.files || images !== draft.images))
      || (draft.submitting && isRunActive)) {
      cancelPeerSend();
    }
  });

  useEffect(() => {
    const draft = pending.current;
    if (!draft?.clientMsgId || !draft.complete || draft.cancelled || draft.submitting || isRunActive) return;
    if (isReservedSteerCommand(input)) { setInput(stripSteerPrefix(input)); return; }
    // Claim before invoking the normal path, including StrictMode effect replays.
    draft.submitting = true;
    void Promise.resolve(submit(draft)).finally(() => finish(draft));
  });

  useEffect(() => {
    if (peerSendStatus !== 'cancelled') return;
    const timer = setTimeout(() => setShown(null), 6_000);
    return () => clearTimeout(timer);
  }, [peerSendStatus]);
  return { track, settle, cancelPeerSend, peerSendStatus, pending };
}

/**
 * B-2239: sends a steer refused with `turn_not_active` once as a normal message,
 * as soon as the client also knows the run ended. It gives up with the notice when
 * the run goes on, the composer changed, or the text is a command; and silently in
 * another conversation, where the text stays in its own draft.
 */
export function useSteerResend(args: UseSteerResendArgs) {
  const { refused, setRefused, release, currentDraftKey, input, setInput, images, files, isRunActive, submit, onGiveUp } = args;
  const { pending, ...peer } = usePeerResend(args);
  useEffect(() => {
    if (!refused) return undefined;
    const timer = setTimeout(() => setRefused({ ...refused, expired: true }), RUN_END_WAIT_MS);
    return () => clearTimeout(timer);
  }, [refused, setRefused]);

  useEffect(() => {
    if (!refused) return;
    const tracked = pending.current?.draftKey === refused.draftKey ? pending.current : null;
    const settle = () => { if (tracked) pending.current = null; setRefused(null); release(refused.draftKey); };
    if (currentDraftKey() !== refused.draftKey) { settle(); return; }
    const changed = !isSameSteerDraft(input, refused.input) || images !== refused.images || files !== refused.files;
    if (changed || refused.expired || refused.text.startsWith('/') || tracked?.cancelled) {
      const sameAccount = !tracked || tracked.userId === args.userId;
      settle();
      if (sameAccount) onGiveUp?.(refused.text);
      return;
    }
    if (isRunActive) return;
    // The next pass, with the plain text in the composer, sends it like any message.
    if (isReservedSteerCommand(input)) { setInput(stripSteerPrefix(input)); return; }
    settle();
    submit();
  }, [refused, setRefused, release, currentDraftKey, input, setInput, images, files, isRunActive, submit, onGiveUp, pending, args.userId]);
  return peer;
}
