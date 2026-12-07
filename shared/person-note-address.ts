/**
 * ADR-243 §1: the syntactic half of the person-note classifier, shared by the
 * server (guard, notes route, scheduled messages) and the client (composer
 * strip). It reads only the text; whether a handle is an account that can read
 * the session is decided on the server.
 *
 * A leading handle is `@` after leading whitespace followed by the longest run
 * of `[A-Za-z0-9_]` (usernames are ASCII). The run ends at whitespace, the end
 * of text, `, : ; ، ؛` or any non-ASCII letter (so "@ayatالصور" yields `ayat`).
 * A run followed by `/ ( . -` and a non-space is a path, call or file name,
 * not a handle. Further handles are read the same way after separators.
 */

/** Most leading handles read; one more makes the draft `tooMany` (refused). */
export const MAX_LEADING_HANDLES = 50;

export type LeadingHandles = {
  /** Handles as written (without `@`), in order, duplicates removed. */
  handles: string[];
  /** True when the draft has more than MAX_LEADING_HANDLES leading handles. */
  tooMany: boolean;
};

const NAME_CHAR = /[A-Za-z0-9_]/;
const SEPARATOR = /[\s,:;،؛]/u;
const NOT_A_HANDLE_AFTER = new Set(['/', '(', '.', '-']);

/** The handle starting at `text[at] === '@'`, or null; `end` is the offset after the name. */
function readHandle(text: string, at: number): { name: string; end: number } | null {
  let end = at + 1;
  while (end < text.length && NAME_CHAR.test(text[end])) end += 1;
  if (end === at + 1) return null;
  const next = text[end];
  if (next !== undefined && NOT_A_HANDLE_AFTER.has(next)) {
    const after = text[end + 1];
    if (after !== undefined && !/\s/u.test(after)) return null;
  }
  return { name: text.slice(at + 1, end), end };
}

/** Skips separators (whitespace and `, : ; ، ؛`) from `from`. */
function skipSeparators(text: string, from: number): number {
  let at = from;
  while (at < text.length && SEPARATOR.test(text[at])) at += 1;
  return at;
}

/**
 * The leading handles of a draft. A draft that starts (after whitespace) with
 * `/` is a command and has none; so does a draft whose first `@` is not a handle.
 */
export function leadingPersonHandles(text: string): LeadingHandles {
  const handles: string[] = [];
  const seen = new Set<string>();
  let at = text.length - text.trimStart().length;
  while (at < text.length && text[at] === '@') {
    const handle = readHandle(text, at);
    if (!handle) break;
    const key = handle.name.toLowerCase();
    if (!seen.has(key)) {
      if (handles.length >= MAX_LEADING_HANDLES) return { handles, tooMany: true };
      seen.add(key);
      handles.push(handle.name);
    }
    at = skipSeparators(text, handle.end);
  }
  return { handles, tooMany: false };
}

/** True when the draft starts with at least one leading handle (the server still decides). */
export function startsWithPersonHandle(text: string): boolean {
  return leadingPersonHandles(text).handles.length > 0;
}

/** Parity table (client strip = server guard, syntactic half): draft → leading handles. */
export const LEADING_HANDLE_TABLE: ReadonlyArray<readonly [string, string[]]> = [
  ['@ayat الصور كثيرة', ['ayat']],
  ['@ayatالصور كثيرة', ['ayat']],
  ['  @ayat, @omar: راجعا', ['ayat', 'omar']],
  ['@ayat،@omar؛ نص', ['ayat', 'omar']],
  ['@ayat. hello', ['ayat']],
  ['@types/node is a package', []],
  ['@Injectable() class A {}', []],
  ['@a.png is a file', []],
  ['@my-lib broke', []],
  ['راجع ما كتبته @ayat', []],
  ['/review @ayat', []],
  ['```\n@ayat\n```', []],
  ['@ الصور', []],
  ['mail@host', []],
  ['@ayat @Ayat نص', ['ayat']],
];
