/**
 * ADR-241 D10 — the typed confirmation phrase of a hard delete, shared by the server
 * (which checks it) and the client (which shows it). Pure functions, no I/O.
 *
 * Normalization (applied to the expected phrase AND to what the user typed): NFC;
 * strip bidi controls (U+200E/F, U+202A–202E, U+2066–2069), zero-width characters
 * (U+200B–200D, U+FEFF), tatweel (U+0640) and Arabic diacritics (U+064B–065F, U+0670);
 * collapse whitespace; trim. A display name that normalizes to nothing, is longer than
 * 60 characters or contains emoji falls back to the short id.
 */

const STRIPPED = /[‎‏‪-‮⁦-⁩​-‍﻿ـً-ٰٟ]/gu;
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const ARABIC_INDIC_DIGITS = /[٠-٩۰-۹]/gu;

/** Longest display name usable as a phrase. */
export const CONFIRM_PHRASE_MAX_LENGTH = 60;

/** The normalized form compared on both sides. */
export function normalizeConfirmPhrase(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.normalize('NFC').replace(STRIPPED, '').replace(/\s+/gu, ' ').trim();
}

/**
 * Short, never-clipped form of a session id: the first UUID segment, or for a long id
 * without one its head and tail around an ellipsis (same as the header chip, B-1878).
 */
export function shortSessionId(sessionId: string): string {
  const head = sessionId.split('-', 1)[0];
  if (head.length <= 12) return head;
  return `${sessionId.slice(0, 6)}…${sessionId.slice(-4)}`;
}

function usable(normalized: string): boolean {
  return normalized.length > 0 && [...normalized].length <= CONFIRM_PHRASE_MAX_LENGTH && !PICTOGRAPHIC.test(normalized);
}

/** The phrase that confirms a single session's hard delete. */
export function sessionConfirmPhrase(displayName: string | null | undefined, sessionId: string): string {
  const normalized = normalizeConfirmPhrase(displayName);
  return usable(normalized) ? normalized : shortSessionId(sessionId);
}

/** The phrase that confirms a project's hard delete (first 8 chars of the id as fallback). */
export function projectConfirmPhrase(displayName: string | null | undefined, projectId: string): string {
  const normalized = normalizeConfirmPhrase(displayName);
  return usable(normalized) ? normalized : projectId.slice(0, 8);
}

/** Arabic noun forms after a number: 1, 2, 3–10, 11–99, and a round hundred (100, 101, 102…). */
type ArabicCountForms = Readonly<{ one: string; two: string; few: string; many: string; hundred: string }>;

const AR_CONVERSATIONS: ArabicCountForms = {
  one: 'محادثة واحدة', two: 'محادثتين', few: 'محادثات', many: 'محادثة', hundred: 'محادثة',
};
const AR_DAYS: ArabicCountForms = { one: 'يوم واحد', two: 'يومين', few: 'أيام', many: 'يوماً', hundred: 'يوم' };

/**
 * A counted Arabic noun with correct number agreement (B-2052): 1 and 2 carry no digit
 * («محادثة واحدة», «محادثتين»); otherwise the last two digits pick the form (3–10 plural,
 * 11–99 accusative singular with tanween, 0–2 after a hundred plain singular).
 */
function arabicCounted(count: number, forms: ArabicCountForms): string {
  if (count === 1) return forms.one;
  if (count === 2) return forms.two;
  const tail = count % 100;
  if (tail >= 3 && tail <= 10) return `${count} ${forms.few}`;
  return `${count} ${tail >= 11 ? forms.many : forms.hundred}`;
}

/** Bulk sessions: the fixed phrase for N items, in each UI language (L-b: both accepted). */
export function bulkDeletePhrases(count: number): { en: string; ar: string } {
  return { en: `delete ${count} conversations`, ar: `احذف ${arabicCounted(count, AR_CONVERSATIONS)}` };
}

/** Settings retention run: the once-per-run phrase. */
export function retentionRunPhrases(count: number, olderThanDays: number, closedDays?: number | null): { en: string; ar: string } {
  if (closedDays != null) return {
    en: `delete ${count} conversations general ${olderThanDays} days closed ${closedDays} days`,
    ar: `احذف ${arabicCounted(count, AR_CONVERSATIONS)} المدة العامة ${arabicCounted(olderThanDays, AR_DAYS)} والمغلقة ${arabicCounted(closedDays, AR_DAYS)}`,
  };
  return {
    en: `delete ${count} conversations older than ${olderThanDays} days`,
    ar: `احذف ${arabicCounted(count, AR_CONVERSATIONS)} أقدم من ${arabicCounted(olderThanDays, AR_DAYS)}`,
  };
}

/** True when `typed` matches `expected` after normalization (digits folded for fixed phrases). */
export function confirmPhraseMatches(typed: string | null | undefined, expected: string): boolean {
  const fold = (value: string) => normalizeConfirmPhrase(value)
    .replace(ARABIC_INDIC_DIGITS, (digit) => String((digit.codePointAt(0) as number) % 16 % 10))
    .toLowerCase();
  const left = fold(typed ?? '');
  return left.length > 0 && left === fold(expected);
}
