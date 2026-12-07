import type { TFunction } from 'i18next';

/** Codes with their own sentence under `chatNotes.errors.*` (ar/en). */
const TRANSLATED_CODES: ReadonlySet<string> = new Set([
  'not_a_note', 'addressee_cannot_read', 'too_many_addressees', 'note_needs_session', 'notes_unavailable',
  'rate_limited', 'not_found', 'textOnly',
]);

/**
 * The composer sentence for a refused note or a person-note guard refusal.
 * Names are joined in the UI language; an unknown code falls back to the
 * server's own sentence, then to a generic one.
 */
export function noteErrorMessage(t: TFunction, code: string, names: string[], serverMessage: string | null = null): string {
  if (TRANSLATED_CODES.has(code)) return t(`chatNotes.errors.${code}`, { names: names.join('، ') });
  return serverMessage ?? t('chatNotes.errors.failed');
}
