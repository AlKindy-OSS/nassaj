/**
 * ADR-243 §3 (M3) / §4 — the server guard refused a send because it is
 * addressed to a person. The frame is a normalized pre-start `complete`
 * (`notStarted: true`) with a `code` and the send's `clientMsgId`.
 *
 * - `addressed_to_person`: the bubble and the outbox entry go first, then the
 *   same text is posted as a note with the same `clientMsgId`. If that post is
 *   refused (even `not_a_note`) the text returns to the composer with the
 *   error; it is never resent as a model prompt.
 * - every other person-note code: the text returns to the composer with its hint.
 */
import { postSessionNote, type NoteRefusalCode } from './notesApi';
import { applySessionNotes } from './sessionNoteStore';

export const PERSON_NOTE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'addressed_to_person', 'addressee_cannot_read', 'too_many_addressees', 'note_needs_session', 'notes_unavailable',
]);

export type PersonNoteRefusalDeps = {
  /** Whether the send is this tab's own (an optimistic row in `sessionId`, or an outbox entry). */
  isOwnSend: (sessionId: string | null, clientMsgId: string) => boolean;
  /**
   * The session the outbox entry was bound to at send time (`bindOutboxSession`);
   * null for an unbound entry, undefined when no entry is held.
   */
  outboxSessionId: (clientMsgId: string) => string | null | undefined;
  /** The session on screen. Used only to clear local UI, never as a note target. */
  viewSessionId: string | null;
  /** Removes the optimistic user row; returns its text, or null when none was held. */
  withdrawOptimistic: (sessionId: string, clientMsgId: string) => string | null;
  /** The outbox copy's text, if any (used when no bubble was held). */
  outboxText: (clientMsgId: string) => string | null;
  removeOutbox: (clientMsgId: string) => void;
  restoreToComposer: (text: string) => void;
  showError: (code: NoteRefusalCode | string, names: string[]) => void;
  /** Ends the spinner/abort state the send started on this session. */
  clearRunState: (sessionId: string) => void;
};

type Frame = { kind?: unknown; code?: unknown; sessionId?: unknown; clientMsgId?: unknown; names?: unknown };

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

const namesOf = (frame: Frame): string[] => (
  Array.isArray(frame.names) ? frame.names.filter((n): n is string => typeof n === 'string') : []
);

/**
 * True when the frame was a person-note refusal (handled here, nothing else
 * should act on it). M1: the note goes only to the session the send was bound
 * to (outbox binding, then the frame's own `sessionId`), never to the session on
 * screen; with neither known nothing is posted and the text is kept.
 */
export function handlePersonNoteRefusal(frame: Frame, deps: PersonNoteRefusalDeps): boolean {
  const code = text(frame.code);
  if (frame.kind !== 'complete' || !code || !PERSON_NOTE_REFUSAL_CODES.has(code)) return false;
  const clientMsgId = text(frame.clientMsgId);
  // Without the send id it cannot be matched: the generic refusal path keeps it as an outbox card.
  if (!clientMsgId) return false;
  const target = deps.outboxSessionId(clientMsgId) ?? text(frame.sessionId);
  const local = target ?? deps.viewSessionId;
  if (!deps.isOwnSend(local, clientMsgId)) return true;
  if (local) deps.clearRunState(local);
  const queued = deps.outboxText(clientMsgId);
  const body = (local ? deps.withdrawOptimistic(local, clientMsgId) : null) ?? queued ?? '';
  deps.removeOutbox(clientMsgId);
  const fail = (failCode: string, names: string[]) => {
    if (body) deps.restoreToComposer(body);
    deps.showError(failCode, names);
  };
  if (code !== 'addressed_to_person') {
    fail(code, namesOf(frame));
    return true;
  }
  if (!target || !body.trim()) {
    fail('failed', []);
    return true;
  }
  void postSessionNote(target, { body, clientMsgId }).then((result) => {
    if (result.ok) applySessionNotes([result.note]);
    else fail(result.code, result.names);
  });
  return true;
}
