/**
 * ADR-243 §4 (M2, H1): the person-note guard of the provider dispatch. An
 * interactive send whose text starts with a person handle is classified by the
 * injected port (the notes module, wired at the composition root, which also
 * reads NASSAJ_CHAT_PERSON_NOTES_ENABLED and answers null when it is off); a
 * note or a refused address is answered with a `notStarted` refusal and never
 * reaches a provider. A missing or failing port refuses too (fail-closed).
 * Peer relay and scheduled turns are `internal_service` and exempt here
 * (scheduled messages check on their own).
 */
import { startsWithPersonHandle } from '../../../../shared/person-note-address.js';

export type PersonNoteRefusal = { code: string; error: string; addressees?: string[]; names?: string[] };
export type PersonNoteGuardPort = (input: {
  command: string; userId: number; sessionId: string | null;
}) => PersonNoteRefusal | null;

const INTERACTIVE_KINDS: ReadonlySet<string> = new Set(['session', 'device_session']);
export const NOTES_UNAVAILABLE: PersonNoteRefusal = Object.freeze({
  code: 'notes_unavailable', error: 'الملاحظات غير متاحة الآن',
});

const isInteractive = (principal: unknown): boolean => {
  const kind = (principal as { authenticationKind?: unknown } | null)?.authenticationKind;
  return typeof kind === 'string' && INTERACTIVE_KINDS.has(kind);
};

/** The refusal for this send, or null to let it continue to the other checks. */
export function personNoteGuardRefusal(input: {
  port: PersonNoteGuardPort | undefined;
  command: string;
  principal: unknown;
  principalId: string | number | null;
  sessionId: string | null;
}): PersonNoteRefusal | null {
  if (!isInteractive(input.principal) || !startsWithPersonHandle(input.command)) return null;
  const userId = Number(input.principalId);
  if (!input.port || !Number.isInteger(userId)) return NOTES_UNAVAILABLE;
  try {
    return input.port({ command: input.command, userId, sessionId: input.sessionId });
  } catch {
    console.error('chat_note_guard_failed', { reason: 'classifier_error' });
    return NOTES_UNAVAILABLE;
  }
}
