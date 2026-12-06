/**
 * ADR-239 §4 (M6): which `@tokens` of a main-chat turn name a person. Shared
 * verbatim by the server (who is notified) and the client (bubble highlight),
 * so the highlight is always a superset of the notification.
 *
 * Code is excluded: fenced blocks (``` or ~~~, an unclosed fence runs to the
 * end) and inline spans between equal backtick runs. A token holding `/` or
 * `(` is a path or a call (`@types/node`, `@Injectable()`), never a person.
 */

/** ADR-238 token rule: `@` at the start or after a non letter/digit/underscore. */
export const MENTION_TOKEN_SOURCE = '(?<![\\p{L}\\p{N}_])@([^\\s@]+)';

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const NOT_A_PERSON = /[/(]/;

/** Blanks `units[start, end)`, keeping newlines, so offsets never move. */
function blank(units: string[], start: number, end: number): void {
  for (let index = start; index < end; index += 1) {
    if (units[index] !== '\n') units[index] = ' ';
  }
}

/** The end offset of the fence opened by `marker` at the line starting at `from`, or the text end. */
function fenceEnd(text: string, from: number, marker: string): number {
  const close = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`);
  let lineStart = text.indexOf('\n', from);
  while (lineStart !== -1) {
    const next = text.indexOf('\n', lineStart + 1);
    const line = text.slice(lineStart + 1, next === -1 ? text.length : next);
    if (close.test(line)) return next === -1 ? text.length : next;
    lineStart = next;
  }
  return text.length;
}

/** Blanks every fenced block; returns the text as UTF-16 code units (offsets match `text`). */
function blankFences(text: string): string[] {
  const units = text.split('');
  let lineStart = 0;
  for (;;) {
    const lineEnd = text.indexOf('\n', lineStart);
    const marker = FENCE_OPEN.exec(text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd))?.[1];
    if (marker) {
      const end = fenceEnd(text, lineStart, marker);
      blank(units, lineStart, end);
      if (end >= text.length) return units;
      lineStart = end + 1;
    } else {
      if (lineEnd === -1) return units;
      lineStart = lineEnd + 1;
    }
  }
}

/** Blanks inline code spans (a run of N backticks closed by the next run of exactly N). */
function blankInlineSpans(units: string[]): void {
  const runs = [...units.join('').matchAll(/`+/g)].map((match) => ({ at: match.index ?? 0, size: match[0].length }));
  for (let open = 0; open < runs.length; open += 1) {
    const close = runs.findIndex((run, index) => index > open && run.size === runs[open].size);
    if (close === -1) continue;
    blank(units, runs[open].at, runs[close].at + runs[close].size);
    open = close;
  }
}

/**
 * The text with every code character replaced by a space (newlines kept). The
 * result has the same length as the input, so token offsets stay valid.
 */
export function stripCodeForMentions(text: string): string {
  if (!text.includes('`') && !text.includes('~~~')) return text;
  const units = blankFences(text);
  blankInlineSpans(units);
  return units.join('');
}

/** True when a token (without `@`) may name a person. */
export function isPersonMentionToken(token: string): boolean {
  return !NOT_A_PERSON.test(token);
}

/** Person tokens outside code, with their offsets in the ORIGINAL text, in order (duplicates kept). */
export function personMentionMatches(text: string): Array<{ index: number; token: string }> {
  const stripped = stripCodeForMentions(text);
  return [...stripped.matchAll(new RegExp(MENTION_TOKEN_SOURCE, 'gu'))]
    .filter((match) => isPersonMentionToken(match[1]))
    .map((match) => ({ index: match.index ?? 0, token: match[1] }));
}

/** Person tokens as written (without `@`), in order, duplicates kept. */
export function personMentionTokens(text: string): string[] {
  return personMentionMatches(text).map((match) => match.token);
}

/** Parity table (server notification = client highlight): text → person tokens. */
export const MENTION_CODE_TABLE: ReadonlyArray<readonly [string, string[]]> = [
  ['hi @sara', ['sara']],
  ['`@sara` is code, @omar is not', ['omar']],
  ['``a ` @sara``', []],
  ['```\n@sara\n```\n@omar', ['omar']],
  ['~~~js\n@Injectable()\nclass A {}\n~~~', []],
  ['log:\n```\nERROR @sara failed', []],
  ['npm i @types/node then ask @sara', ['sara']],
  ['@Injectable() decorates; @omar reviews', ['omar']],
  ['an unmatched ` then @sara', ['sara']],
  ['mail@host is not a mention', []],
  ['مرحبا @سارة', ['سارة']],
  ['    ```\n@sara (indented four: not a fence)', ['sara']],
];
