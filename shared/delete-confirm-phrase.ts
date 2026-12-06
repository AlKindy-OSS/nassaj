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

/** Bulk sessions: the fixed phrase for N items, in each UI language (L-b: both accepted). */
export function bulkDeletePhrases(count: number): { en: string; ar: string } {
  return { en: `delete ${count} conversations`, ar: `احذف ${count} محادثة` };
}

/** Settings retention run: the once-per-run phrase. */
export function retentionRunPhrases(count: number, olderThanDays: number): { en: string; ar: string } {
  return {
    en: `delete ${count} conversations older than ${olderThanDays} days`,
    ar: `احذف ${count} محادثة أقدم من ${olderThanDays} يوما`,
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
