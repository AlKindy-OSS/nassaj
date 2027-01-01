/**
 * Text handling for mid-turn steering (T-1903). The model-facing wrapper is
 * generated HERE only; user text can never form or close a wrapper tag because
 * every `&`, `<` and `>` it contains is entity-escaped first, which also defeats
 * entity-encoded, case-varied and whitespace-padded variants of the tag.
 */

// eslint-disable-next-line boundaries/dependencies -- ADR-219 م-2: the pure wrapper-tag escape leaf shared by every stdin writer.
import { escapePeerWrapperTags } from '../peer-relay/peer-wire.js';

export const STEER_MAX_CHARS = 4000;
/**
 * Separate bound for the server-built attachments note (absolute paths of up to
 * 50 images and 20 files): it never counts toward the typed text's limit.
 */
export const STEER_NOTE_MAX_CHARS = 32_000;
const DISPLAY_NAME_MAX = 64;
// C0 (minus \t \n), DEL, C1, zero-width/bidi marks, line/paragraph separators,
// bidi overrides/isolates and BOM (written as escapes: invisible characters in source are a trap).
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/gu;

export type SanitizeResult = { ok: true; text: string } | { ok: false; code: 'text_empty' | 'text_too_long' };

/**
 * NFC-normalizes, strips control characters and enforces the length bound.
 * `allowEmpty` admits an empty text for a steer that carries attachments.
 */
export function sanitizeSteerText(raw: unknown, { allowEmpty = false } = {}): SanitizeResult {
  if (typeof raw !== 'string') return { ok: false, code: 'text_empty' };
  // Bound the work before normalizing an attacker-sized string.
  if (raw.length > STEER_MAX_CHARS * 4) return { ok: false, code: 'text_too_long' };
  const text = raw.normalize('NFC').replace(/\r\n?/gu, '\n').replace(CONTROL_CHARS, '').trim();
  if (!text && !allowEmpty) return { ok: false, code: 'text_empty' };
  if (text.length > STEER_MAX_CHARS) return { ok: false, code: 'text_too_long' };
  return { ok: true, text };
}

/** Entity-escapes `& < >`, then neutralizes the full-width/compatibility `<` forms of a peer wrapper (ADR-219). */
export function escapeMarkup(value: string): string {
  return escapePeerWrapperTags(value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;'));
}

function unescapeMarkup(value: string): string {
  return value.replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&quot;/gu, '"').replace(/&amp;/gu, '&');
}

/** Attribute-safe display name (never an email or id). */
export function escapeDisplayName(name: unknown): string {
  const plain = typeof name === 'string' ? name.normalize('NFC').replace(CONTROL_CHARS, '').trim() : '';
  const bounded = (plain || 'member').slice(0, DISPLAY_NAME_MAX);
  return escapeMarkup(bounded).replace(/"/gu, '&quot;');
}

/** Who wrote a steer, relative to the running turn: its own starter, or another member. */
export type SteerAuthorRole = 'owner' | 'member';

/**
 * The exact model-facing payload; `null` when the wrapped TEXT exceeds
 * STEER_MAX_CHARS or the attachments `note` exceeds STEER_NOTE_MAX_CHARS. The
 * note (server-built path list) follows the text and never counts toward the
 * text's bound; with no text it stands alone.
 * `role="owner"` marks a note from the turn's own starter (a self-steer);
 * `role="member"` one from another session member.
 */
export function buildSteerWrapper(displayName: string, text: string, role: SteerAuthorRole = 'member',
  note = ''): string | null {
  if (note.length > STEER_NOTE_MAX_CHARS) return null;
  const tagRole = role === 'owner' ? 'owner' : 'member';
  const head = `<nassaj-steer from="${escapeDisplayName(displayName)}" role="${tagRole}">\n`;
  const tail = '\n</nassaj-steer>';
  const escapedText = escapeMarkup(text);
  if (head.length + escapedText.length + tail.length > STEER_MAX_CHARS) return null;
  const body = text ? escapedText + escapeMarkup(note) : escapeMarkup(note.trimStart());
  return head + body + tail;
}

/**
 * Whether a recorded user text may be a person's mid-turn message. Only for withholding: a look-alike
 * counts too, so it must never grant anything or attribute a text to anyone.
 */
export function mayBeSteer(recorded: string): boolean {
  return recorded.startsWith('<nassaj-steer ');
}

const WRAPPER = /^<nassaj-steer from="([^"<>]*)" role="(?:member|owner)">\n([^<>]*)\n<\/nassaj-steer>$/u;

/**
 * Strips the server wrapper for DISPLAY. Callers must only use it on a row whose
 * identity was proven from the ingress table; it is never an authorship signal.
 */
export function unwrapSteerForDisplay(wrapped: string): string | null {
  const match = WRAPPER.exec(wrapped);
  return match ? unescapeMarkup(match[2]) : null;
}

/** ADR-249: one text turn of a session excerpt. */
export type ExcerptTurn = { role: 'user' | 'assistant'; text: string };

const EXCERPT_TITLE_MAX = 120;

/** Attribute value: `&`, `<`, `>` and `"` as entities, control characters removed (ADR-249 §6). */
function escapeExcerptAttribute(value: string): string {
  return escapeMarkup(value.normalize('NFC').replace(CONTROL_CHARS, ' ')).replace(/"/gu, '&quot;');
}

/**
 * ADR-249 §6: the model-facing excerpt wrapper. Body text is markup-escaped and
 * never sits inside an attribute, so no content can close or forge the wrapper.
 * A mitigation against prompt confusion, not prevention of prompt injection.
 */
export function buildExcerptWrapper(title: string, sourceId: string, turns: readonly ExcerptTurn[], omitted: number): string {
  const safeTitle = escapeExcerptAttribute((title || '').slice(0, EXCERPT_TITLE_MAX));
  const body = turns.map(turn => `[${turn.role === 'user' ? 'user' : 'assistant'}] ${escapeMarkup(turn.text)}`).join('\n');
  return `<nassaj-session-excerpt source="${escapeExcerptAttribute(sourceId)}" title="${safeTitle}" `
    + `turns="${turns.length}" omitted="${Math.max(0, Math.trunc(omitted))}">\n${body}\n</nassaj-session-excerpt>`;
}
