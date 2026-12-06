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

const TRAILING_PUNCTUATION = /[^\p{L}\p{N}_]+$/u;

/**
 * B-1878: names written as `@name` that match no room member, so the server
 * will notify no one for them. Mirrors the server's candidates (as written and
 * with trailing punctuation stripped) and its case-insensitive match. A token
 * still open at the end that may complete to a member is not flagged yet.
 */
export function mentionsOutsideRoom(body: string, members: ReadonlyArray<{ username: string }>): string[] {
  const names = new Set(members.map((member) => member.username.toLocaleLowerCase()));
  const open = OPEN_MENTION_PATTERN.exec(body)?.[1]?.toLocaleLowerCase();
  const outside = new Set<string>();
  for (const match of body.matchAll(mentionTokenPattern())) {
    const written = match[1];
    const candidates = [written, written.replace(TRAILING_PUNCTUATION, '')].map((name) => name.toLocaleLowerCase());
    if (candidates.some((name) => name && names.has(name))) continue;
    const typing = written.toLocaleLowerCase() === open && [...names].some((name) => name.startsWith(open));
    if (!typing) outside.add(written.replace(TRAILING_PUNCTUATION, '') || written);
  }
  return [...outside];
}
