import { useLayoutEffect, useRef, useState } from 'react';

import { readExecutionLimits, type ExecutionLimits } from '../../../../shared/execution-limits.contract';

export type ExecutionScope = {
  provider: string;
  sessionId: string | null;
  permissionMode: string;
  memberId: string | null;
};

type Turn = ExecutionScope & { clientMsgId: string };
type Listener = {
  reset: () => void;
  sent: (message: Record<string, unknown>) => void;
  received: (frame: Record<string, unknown>) => void;
};

// Like the control outbox, observe socket events before React batches frames.
// Only mounted composers retain a pending id or a decision. Nothing is persisted.
const listeners = new Set<Listener>();

/** Forget both pending and confirmed turns at an identity boundary. */
export function clearExecutionLimits() {
  listeners.forEach(listener => listener.reset());
}

/** Mark an outgoing command only once the socket has accepted the send. */
export function observeExecutionSend(message: unknown) {
  if (!message || typeof message !== 'object') return;
  listeners.forEach(listener => listener.sent(message as Record<string, unknown>));
}

/** Consume private decisions separately from the transcript and other control frames. */
export function observeExecutionFrame(frame: unknown): boolean {
  if (!frame || typeof frame !== 'object') return false;
  const data = frame as Record<string, unknown>;
  const privateFrame = data.type === 'execution-limits';
  if (privateFrame || data.kind === 'session_created' || data.turnKey) {
    listeners.forEach(listener => listener.received(data));
  }
  return privateFrame;
}

function matchesView(turn: Turn, scope: ExecutionScope) {
  return turn.provider === scope.provider && turn.memberId === scope.memberId
    && turn.permissionMode === scope.permissionMode && turn.sessionId === scope.sessionId;
}

function announcedSession(frame: Record<string, unknown>, turn: Turn) {
  if (frame.kind !== 'session_created' || (frame.provider && frame.provider !== turn.provider)) return null;
  if ((frame.clientMsgId ?? frame.turnKey) !== turn.clientMsgId) return null;
  if (frame.turnKey != null && frame.turnKey !== turn.clientMsgId) return null;
  if (turn.sessionId && frame.parentSessionId !== turn.sessionId) return null;
  const id = frame.newSessionId || frame.sessionId;
  return typeof id === 'string' && id ? id : null;
}

// Antigravity reports launch limits once, under the temporary spawn key.
// Its post-completion handover changes the address of that same turn.
function adoptConfirmedLimits(
  decision: ExecutionLimits | null, turn: Turn, frame: Record<string, unknown>, sessionId: string,
) {
  if (!decision || turn.provider !== 'antigravity' || frame.provider !== turn.provider
    || frame.sessionId !== sessionId || frame.newSessionId !== sessionId || frame.parentSessionId !== turn.sessionId
    || decision.provider !== turn.provider || decision.sessionId !== turn.sessionId
    || decision.clientMsgId !== turn.clientMsgId) return null;
  return readExecutionLimits({ ...decision, sessionId });
}

/** Only the last local send may populate the view, even after switching away and back. */
export function useExecutionLimits({ memberId, provider, permissionMode, sessionId }: ExecutionScope) {
  const pending = useRef<Turn | null>(null);
  const [limits, setLimits] = useState<ExecutionLimits | null>(null);
  useLayoutEffect(() => {
    const scope = { memberId, provider, permissionMode, sessionId };
    const reset = () => {
      pending.current = null;
      setLimits(null);
    };
    if (pending.current && !matchesView(pending.current, scope)) reset();
    const listener: Listener = {
      reset,
      sent(message) {
        if (message.type !== `${provider}-command`) return;
        const options = message.options as Record<string, unknown> | undefined;
        if ((message.sessionId || options?.sessionId || null) !== sessionId) return;
        reset();
        const clientMsgId = options?.clientMsgId;
        if (!memberId || typeof clientMsgId !== 'string' || !clientMsgId || options?.permissionMode !== permissionMode) return;
        pending.current = { ...scope, clientMsgId };
      },
      received(frame) {
        const turn = pending.current;
        if (!turn) return;
        if (frame.type === 'execution-limits') {
          const decision = readExecutionLimits(frame);
          if (decision && decision.provider === provider && decision.clientMsgId === turn.clientMsgId
            && decision.sessionId === turn.sessionId) setLimits(decision);
          return;
        }
        const announced = announcedSession(frame, turn);
        if (announced && announced !== turn.sessionId) {
          pending.current = { ...turn, sessionId: announced };
          setLimits(previous => adoptConfirmedLimits(previous, turn, frame, announced));
          return;
        }
        if (frame.sessionId === turn.sessionId && frame.turnKey && frame.turnKey !== turn.clientMsgId) reset();
      },
    };
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, [memberId, provider, permissionMode, sessionId]);
  return limits?.sessionId === sessionId && limits.provider === provider ? limits : null;
}
