/**
 * ADR-238 §1 (L12): the one mention token rule. An `@` counts only at the start
 * of the text or after a character that is not a letter, digit or `_`, so
 * `mail@host` is not a mention. The server owns resolution; the client uses the
 * rule only to highlight and to offer completions (highlight ⊇ notification).
 */
/** Same source as the server's `MENTION_TOKEN_PATTERN` (mentions.ts). */
export const MENTION_TOKEN_SOURCE = '(?<![\\p{L}\\p{N}_])@([^\\s@]+)';

/** A fresh global matcher (a shared `g` regex would carry `lastIndex` between callers). */
export const mentionTokenPattern = (): RegExp => new RegExp(MENTION_TOKEN_SOURCE, 'gu');

/** The open token right before the cursor, for completion (`@` + partial name). */
export const OPEN_MENTION_PATTERN = /(?<![\p{L}\p{N}_])@([^\s@]*)$/u;

/** Splits a body into plain text and `@token` parts by the ADR-238 token rule. */
export function splitMentions(body: string): Array<{ text: string; mention: boolean }> {
  const parts: Array<{ text: string; mention: boolean }> = [];
  let last = 0;
  for (const match of body.matchAll(mentionTokenPattern())) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ text: body.slice(last, start), mention: false });
    parts.push({ text: match[0], mention: true });
    last = start + match[0].length;
  }
  if (last < body.length) parts.push({ text: body.slice(last), mention: false });
  return parts;
}
