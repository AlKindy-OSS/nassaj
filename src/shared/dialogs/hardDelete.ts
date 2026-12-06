import type { TFunction } from 'i18next';

import type { DeleteCounts } from './dialogService';

/**
 * B-1880 / ADR-241 D10 — client reading of the hard-delete contract: the
 * server preview (phrase + counts), the phrase in the user's UI language, and
 * one plain-words message per refusal code. Pure helpers; strings live in the
 * `common` namespace so the sidebar and Settings share them.
 */

/** What `GET …/delete-preview` returns inside the success envelope. */
export interface DeletePreview {
  confirmPhrase: string;
  counts: DeleteCounts;
  filesKept: boolean;
}

export interface DeleteFailure {
  status: number;
  code: string | null;
  message: string | null;
}

/** Codes that have their own message (TRANSCRIPT_REMOVAL_RETRY keeps its sidebar copy). */
export const HARD_DELETE_ERROR_CODES = [
  'HARD_DELETE_REQUIRES_TRANSCRIPT',
  'DELETION_UNAVAILABLE',
  'DELETE_CONFIRM_MISMATCH',
  'SESSION_BUSY',
  'OPENCODE_DELETE_RETRY',
  'RETENTION_RUN_INVALID',
  'RETENTION_RUN_EXHAUSTED',
  'RETENTION_NOT_OLD_ENOUGH',
] as const;

const OWN_CODES = new Set<string>(HARD_DELETE_ERROR_CODES);
const RETRY_CODES = new Set(['TRANSCRIPT_REMOVAL_RETRY', 'OPENCODE_DELETE_RETRY']);

const FALLBACKS: Record<(typeof HARD_DELETE_ERROR_CODES)[number], string> = {
  HARD_DELETE_REQUIRES_TRANSCRIPT: 'A permanent delete must also remove the conversation file. Nothing was deleted.',
  DELETION_UNAVAILABLE: 'Permanent delete is temporarily unavailable. Archiving still works.',
  DELETE_CONFIRM_MISMATCH: 'The text you typed did not match. Nothing was deleted.',
  SESSION_BUSY: 'This conversation is still running. Stop it first, then delete it.',
  OPENCODE_DELETE_RETRY: 'The OpenCode conversation could not be removed right now. Nothing was deleted. Try again?',
  RETENTION_RUN_INVALID: 'This deletion run expired. Nothing more was deleted; run it again.',
  RETENTION_RUN_EXHAUSTED: 'This deletion run already deleted the number of conversations you confirmed.',
  RETENTION_NOT_OLD_ENOUGH: 'Some conversations were kept because they are newer than the retention period.',
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/** Reads a preview response; a refusal or a malformed body becomes a failure. */
export async function readDeletePreview(response: Response): Promise<{ preview: DeletePreview } | { error: DeleteFailure }> {
  const body: unknown = await Promise.resolve().then(() => response.json()).catch(() => null);
  const data = isRecord(body) && isRecord(body.data) ? body.data : null;
  if (response.ok && data && typeof data.confirmPhrase === 'string' && data.confirmPhrase.length > 0) {
    const raw = isRecord(data.counts) ? data.counts : {};
    return { preview: {
      confirmPhrase: data.confirmPhrase,
      counts: {
        sessions: count(raw.sessions),
        teamMessages: count(raw.teamMessages),
        peerMessages: count(raw.peerMessages),
        scheduled: count(raw.scheduled),
      },
      filesKept: data.filesKept !== false,
    } };
  }
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  return { error: {
    status: response.status,
    code: typeof error?.code === 'string' ? error.code : null,
    message: typeof error?.message === 'string' ? error.message : null,
  } };
}

/** The phrase in the UI language: Arabic for `ar*`, English otherwise (the server accepts both). */
export function phraseForLanguage(phrases: { en: string; ar: string }, language: string | undefined): string {
  return language?.toLowerCase().startsWith('ar') ? phrases.ar : phrases.en;
}

/** The localized message for a hard-delete code, or null when the code is not one of them. */
export function hardDeleteErrorMessage(t: TFunction, code: string | null | undefined): string | null {
  if (!code || !hasHardDeleteMessage(code)) return null;
  return t(`hardDelete.errors.${code}`, {
    ns: 'common', defaultValue: FALLBACKS[code as keyof typeof FALLBACKS],
  }) as string;
}

/** True when the code has its own hard-delete message. */
export function hasHardDeleteMessage(code: string | null | undefined): boolean {
  return typeof code === 'string' && OWN_CODES.has(code);
}

/** True for the codes where nothing changed and an immediate retry may succeed. */
export function isRetryableDeleteCode(code: string | null | undefined): boolean {
  return code !== null && code !== undefined && RETRY_CODES.has(code);
}
