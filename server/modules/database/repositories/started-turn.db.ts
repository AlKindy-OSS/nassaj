/**
 * ADR-239 §4 (C1, M2, M3, N1, N2): the claimed → started transition of one
 * turn, and the only caller of the coordination store's `markStarted`. Until
 * the turn has transitioned, each activity frame runs one conditional write
 * (`transitionStarted`); the row it returns is the only signal that may queue
 * mention resolution, and resolution never runs inside that write.
 */
import { messageCoordinationDb } from './message-coordination.db.js';

export type MentionOrigin = 'interactive';
export type StartedTurnInput = { clientMsgId: string; userId: number; provider: string; sessionId: string };
/** Installed at the composition root by the mention module; the default is never ready. */
export type StartedTurnHooks = {
  /** Main-chat mentions can resolve now (flags and schema). */
  isReady(): boolean;
  /** Called on a later tick for a started interactive turn, and again at its verdict. */
  onInteractiveStarted(ingressId: number): void;
};
export type StartedTurnAcceptor = {
  /** Records model activity for the turn (the former markStarted call); true when a row was updated. */
  accept(input: StartedTurnInput): boolean;
  /** The turn's final verdict arrived: re-queue a resolution that may have been deferred. */
  settle(): void;
};
/** The slice of messageCoordinationDb the acceptor uses (tests of callers may stub it). */
export type StartedTurnStore = {
  markStarted?: (input: StartedTurnInput) => unknown;
  transitionStarted?: typeof messageCoordinationDb.transitionStarted;
};

/** Interactive human authentication kinds (allow-list); anything else, or none, is not a person's send. */
const INTERACTIVE_KINDS: ReadonlySet<string> = new Set(['session', 'device_session']);
const NEVER: StartedTurnHooks = { isReady: () => false, onInteractiveStarted: () => undefined };
let hooks: StartedTurnHooks = NEVER;

/** `'interactive'` only for an allow-listed authentication kind of the dispatching principal. */
export function mentionOriginForPrincipal(principal: unknown): MentionOrigin | null {
  const kind = (principal as { authenticationKind?: unknown } | null)?.authenticationKind;
  return typeof kind === 'string' && INTERACTIVE_KINDS.has(kind) ? 'interactive' : null;
}

/** Installs the mention hooks; `null` restores the never-ready default. */
export function configureStartedTurnHooks(next: StartedTurnHooks | null): void {
  hooks = next ?? NEVER;
}

const readyNow = (): boolean => {
  try {
    return hooks.isReady() === true;
  } catch {
    return false;
  }
};

function queueResolution(ingressId: number): void {
  setImmediate(() => {
    try {
      hooks.onInteractiveStarted(ingressId);
    } catch (error) {
      console.error('chat_mentions_queue_failed', { ingressId, error: error instanceof Error ? error.name : 'unknown' });
    }
  }).unref?.();
}

/** The SQLite code (or error name) of a failure; never its message, which may quote data. */
const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown';
};

const validInput = (input: StartedTurnInput): boolean => Boolean(input.clientMsgId && input.provider && input.sessionId)
  && Number.isInteger(input.userId);

/**
 * One acceptor per turn (per provider run). Before the transition each frame
 * costs one UPDATE (plus one SELECT when it moved nothing); afterwards frames
 * call markStarted as before. A store or database without the ADR-239 write
 * falls back to markStarted on every frame, with no mentions.
 */
export function createStartedTurnAcceptor(store: StartedTurnStore | null | undefined = messageCoordinationDb): StartedTurnAcceptor {
  let done = false;
  let interactiveIngressId: number | null = null;
  const markStarted = (input: StartedTurnInput): boolean => store?.markStarted?.(input) === true;
  return {
    accept(input) {
      if (done || !validInput(input) || !store?.transitionStarted) return markStarted(input);
      let outcome: ReturnType<typeof messageCoordinationDb.transitionStarted>;
      try {
        outcome = store.transitionStarted(input, readyNow());
      } catch (error) {
        done = true; // e.g. pre-ADR-239 shape: the plain lifecycle write, no mentions
        // T-1: one content-free line per turn (provider and error code only).
        console.error('started_turn_transition_failed', { provider: input.provider, error: errorCode(error) });
        return markStarted(input);
      }
      if (outcome === 'pending') return false;
      done = true;
      if (outcome === 'not_claimed') return markStarted(input);
      if (outcome.mentionOrigin === 'interactive' && readyNow()) {
        interactiveIngressId = outcome.id;
        queueResolution(outcome.id);
      }
      return true;
    },
    settle() {
      if (interactiveIngressId !== null) queueResolution(interactiveIngressId);
    },
  };
}
