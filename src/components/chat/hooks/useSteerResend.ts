import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { isTurnEndingEvent, type ControlEventLogLike, type PeerTurnRefusal } from '../../session-steer/useSessionSteer';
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
};

/** The normal send rechecks this after every asynchronous guard. */
export type PeerSubmit = { clientMsgId: string; cancelled: boolean; dispatched: boolean };

type PeerDraft = RefusedSteer & PeerSubmit & {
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
  /** Frees the one-steer-at-a-time lock, held until the refused steer is settled. */
  release: () => void;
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
  const [peerSendStatus, setStatus] = useState<'waiting' | 'cancelled' | null>(null);
  const finish = useCallback((draft: PeerDraft) => {
    if (pending.current !== draft) return;
    pending.current = null;
    release();
    setStatus(draft.dispatched ? null : 'cancelled');
  }, [release]);
  const cancelPeerSend = useCallback(() => {
    const draft = pending.current;
    if (!draft || draft.dispatched) return;
    draft.cancelled = true;
    if (draft.clientMsgId) finish(draft);
  }, [finish]);
  const track = useCallback((snapshot: RefusedSteer) => {
    if (!context?.turnId || !sessionId || userId == null) return;
    setStatus(null);
    pending.current = {
      ...snapshot, sessionId, turnId: context.turnId, userId, epoch: context.epoch,
      cursor: context.controlEvents.events.at(-1)?.seq ?? 0,
      clientMsgId: '', complete: false, unprovenEnd: false, submitting: false, cancelled: !context.connected, dispatched: false,
    };
  }, [context, sessionId, userId]);
  const settle = useCallback((refusal?: PeerTurnRefusal) => {
    const draft = pending.current;
    if (!refusal) { pending.current = null; return; }
    if (!draft) { release(); setStatus('cancelled'); return; }
    if (draft.cancelled || draft.unprovenEnd || refusal.sessionId !== draft.sessionId || refusal.turnId !== draft.turnId
      || draft.text.startsWith('/') || draft.text.toLowerCase() === 'help') {
      finish(draft);
      return;
    }
    draft.clientMsgId = refusal.clientMsgId;
    setStatus('waiting');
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
      || (input !== draft.input && !stripped)
      || files !== draft.files || images !== draft.images || (draft.submitting && isRunActive)) {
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
    const timer = setTimeout(() => setStatus(null), 6_000);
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
    const settle = () => { pending.current = null; setRefused(null); release(); };
    if (currentDraftKey() !== refused.draftKey) { settle(); return; }
    const changed = !isSameSteerDraft(input, refused.input) || images !== refused.images || files !== refused.files;
    if (changed || refused.expired || refused.text.startsWith('/') || pending.current?.cancelled) {
      const sameAccount = !pending.current || pending.current.userId === args.userId;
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
