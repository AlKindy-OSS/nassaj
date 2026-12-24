/**
 * ADR-273 §3.3 — the credential a turn names: the member's pick, else the one the picker shows, so
 * what runs is what was on screen. A pinned chat's turns name it too: when another tab has moved
 * the chat meanwhile, the server refuses the turn instead of spending an account nobody saw. The
 * chat is switched by its own route, never by a turn.
 *
 * A pin is per chat and unit, so everything here is kept per harness AND engine: a Claude pick
 * never travels with a vendor engine, and changing the engine starts over for the new unit.
 *
 * Kept outside React because the composer, the realtime handler and the picker all touch it, and
 * the pick has to outlive the move from "new chat" to the chat's own page.
 */
import { readCredentialRef, type CredentialRef } from './credentialRef';

export type TurnTarget = { sessionId: string | null; provider: string; engine: string | null };
/**
 * `sessionId: null`: the member's accounts themselves changed, whatever the chat; `mainAccount`
 * when it was the first account of a harness, which Settings probes apart from the list.
 */
export type TurnEnd = { sessionId: string | null; mainAccount?: boolean };
/** True from a listener that has the chat's accounts on screen, so its notice can speak of them. */
type TurnListener = (end: TurnEnd) => boolean | void;
/** The provider refused an account; it is not named in a frame replayed after a reconnect. */
export type Rejection = { account: CredentialRef | null; /** The provider's own words. */ detail: string | null };
/** What a final frame says about the credential of its turn; a refused message ran on nothing. */
export type TurnCredentialFrame = {
  code?: unknown; pinnedCredentialId?: unknown; ranOnCredentialId?: unknown; selectionLost?: { reason?: unknown; credential?: unknown } | null;
};
/** The last reply of a chat ran on another credential than the one the chat names. */
export type ReplyElsewhere = { credentialId: string; reason: string | null; lost: CredentialRef | null };

const keyOf = ({ sessionId, provider, engine }: TurnTarget): string => JSON.stringify([sessionId, provider, engine]);

const picks = new Map<string, string>();
const shown = new Map<string, string>();
/** What each message of this page was sent with; read only when it is refused. */
const sentWith = new Map<string, string>();
const sentTurns = new Map<string, { target: TurnTarget; credentialId: string }>();
const repliesElsewhere = new Map<string, ReplyElsewhere>();
/** The account a chat's provider refused; null once dealt with here, which an older answer never undoes. */
const rejections = new Map<string, Rejection | null>();
const listeners = new Set<TurnListener>();

const put = (map: Map<string, string>, target: TurnTarget, credentialId: string | null): void => {
  if (credentialId) map.set(keyOf(target), credentialId);
  else map.delete(keyOf(target));
};

/** The member picked a credential for a chat that has no pin yet; null forgets the pick. */
export const setPickedCredential = (target: TurnTarget, credentialId: string | null): void => put(picks, target, credentialId);
export const pickedCredentialId = (target: TurnTarget): string | null => picks.get(keyOf(target)) ?? null;

/** What the picker shows for a chat; null when its body takes no choice or the account does not work. */
export const setShownCredential = (target: TurnTarget, credentialId: string | null): void => put(shown, target, credentialId);

/** The credential the next turn names, or null to leave the decision to the server. */
export const turnCredentialId = (target: TurnTarget): string | null =>
  pickedCredentialId(target) ?? shown.get(keyOf(target)) ?? null;

/** A turn left naming this credential; a new chat's session id is not known yet. */
export function noteCredentialSent(clientMsgId: string, target: TurnTarget, credentialId: string): void {
  sentWith.set(clientMsgId, credentialId);
  if (!target.sessionId) sentTurns.set(clientMsgId, { target, credentialId });
}

export const sentCredentialId = (clientMsgId: unknown): string | null =>
  (typeof clientMsgId === 'string' ? sentWith.get(clientMsgId) ?? null : null);

/** The chat that turn opened has its id: the pick is now that chat's, not the next new chat's. */
export function noteSessionBorn(clientMsgId: string, sessionId: string): void {
  const turn = sentTurns.get(clientMsgId);
  if (!turn) return;
  sentTurns.delete(clientMsgId);
  setPickedCredential({ ...turn.target, sessionId }, turn.credentialId);
  if (pickedCredentialId(turn.target) === turn.credentialId) setPickedCredential(turn.target, null);
}

function replyElsewhere({ pinnedCredentialId, ranOnCredentialId, selectionLost }: TurnCredentialFrame): ReplyElsewhere | null {
  if (typeof ranOnCredentialId !== 'string') return null;
  if (!selectionLost && ranOnCredentialId === pinnedCredentialId) return null;
  return {
    credentialId: ranOnCredentialId,
    reason: typeof selectionLost?.reason === 'string' ? selectionLost.reason : null,
    lost: readCredentialRef(selectionLost?.credential),
  };
}

/** Kept per chat so a member who was elsewhere as the reply ended still reads what it was billed to. */
export const lastReplyElsewhere = (sessionId: string | null): ReplyElsewhere | null =>
  (sessionId ? repliesElsewhere.get(sessionId) ?? null : null);

/** A final frame arrived. When it names the chat's pin, a pick is over and the picker is read again. */
export function noteTurnEnded(sessionId: string, target: { provider: string; engine: string | null }, frame: TurnCredentialFrame): void {
  const elsewhere = replyElsewhere(frame);
  if (elsewhere) repliesElsewhere.set(sessionId, elsewhere);
  else repliesElsewhere.delete(sessionId);
  if (typeof frame.pinnedCredentialId === 'string' || frame.code === 'CREDENTIAL_PIN_MISMATCH') {
    setPickedCredential({ ...target, sessionId }, null);
    setShownCredential({ ...target, sessionId }, null);
  }
  // Dealt with before this turn: whether this one was refused too is the server's to say.
  if (rejections.get(sessionId) === null) rejections.delete(sessionId);
  announce(sessionId);
}

/** The accounts of a chat are read again; with null, those of every chat on screen. */
function announce(sessionId: string | null, mainAccount = false): boolean {
  return [...listeners].map((listener) => listener({ sessionId, mainAccount })).includes(true);
}

/** An account was corrected or changed: what was refused before is worth another try. */
const dealtWith = (): void => rejections.forEach((_, sessionId) => rejections.set(sessionId, null));

/** The member linked, added, shared or removed an account in Settings; a corrected key is worth another try. */
export function noteAccountsChanged(): void {
  dealtWith();
  announce(null);
}

/** A vendor's main key was saved or removed, or a harness was moved between key and subscription. */
export function noteMainAccountChanged(): void {
  dealtWith();
  announce(null, true);
}

export const CREDENTIAL_REJECTED = 'credential_rejected';

type RejectionFrame = { credential?: unknown; reason?: unknown };
const readRejection = ({ credential, reason }: RejectionFrame): Rejection => ({
  account: readCredentialRef(credential),
  detail: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
});

/** The server's own memory of it, read with the picker: what a reloaded page starts from. */
export function noteStoredRejection(sessionId: string | null, rejected: unknown): void {
  if (!sessionId || rejections.has(sessionId) || (rejected as { code?: unknown } | null | undefined)?.code !== CREDENTIAL_REJECTED) return;
  rejections.set(sessionId, readRejection(rejected as RejectionFrame));
}

/** The provider refused the account of a running turn. False when no notice on screen says so. */
export function noteCredentialRejected(sessionId: string | null | undefined, frame: RejectionFrame): boolean {
  if (!sessionId) return false;
  rejections.set(sessionId, readRejection(frame));
  return announce(sessionId);
}

export const rejectionOf = (sessionId: string | null): Rejection | null =>
  (sessionId ? rejections.get(sessionId) ?? null : null);

export const forgetRejection = (sessionId: string | null): void => { if (sessionId) rejections.set(sessionId, null); };

const SWITCHED_FRAME = 'session_credential_changed';

/** Another tab or device moved a chat to another account. Reads the raw socket frame. */
export function ingestCredentialFrame(raw: unknown): void {
  // Most frames are stream deltas: they are not parsed a second time.
  if (typeof raw !== 'string' || !raw.includes(SWITCHED_FRAME)) return;
  try {
    const frame = JSON.parse(raw) as { type?: unknown; sessionId?: unknown };
    if (frame?.type === SWITCHED_FRAME && typeof frame.sessionId === 'string') {
      forgetRejection(frame.sessionId);
      announce(frame.sessionId);
    }
  } catch { /* not a frame of ours */ }
}

export function onTurnEnded(listener: TurnListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Another member signed in, or a test starts over. */
export function resetCredentialTurns(): void {
  picks.clear();
  shown.clear();
  sentWith.clear();
  sentTurns.clear();
  repliesElsewhere.clear();
  rejections.clear();
}
