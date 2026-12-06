/**
 * Test-only (qa L6): the server's candidate derivation mirrored on the client
 * and the shared parity table of ADR-238 §1.
 */
import { mentionTokenPattern } from './mentionToken';

/** Tokens as written, in order of appearance (duplicates kept). */
export function mentionTokens(body: string): string[] {
  return [...body.matchAll(mentionTokenPattern())].map((match) => match[1]);
}

/** The token as written and, when different, with trailing punctuation stripped. */
export function mentionCandidates(token: string): string[] {
  const stripped = token.replace(/[^\p{L}\p{N}_]+$/u, '');
  return stripped && stripped !== token ? [token, stripped] : [token];
}

/** Distinct candidate names of a body in order (the server's `mentionCandidates(body)`). */
export function mentionCandidateNames(body: string): string[] {
  return [...new Set(mentionTokens(body).flatMap(mentionCandidates))];
}

/**
 * Parity table (ADR-238 §1): a verbatim copy of `MENTION_TOKEN_TABLE` in
 * server/modules/internal-session-chat/mentions.test.ts. The server module
 * cannot be imported here (it opens the database), so both sides keep this
 * one table; change them together.
 */
export const MENTION_PARITY_TABLE: ReadonlyArray<readonly [string, string[]]> = [
  ['@sara hi', ['sara']],
  ['hi @sara', ['sara']],
  ['@sara, @sara. @sara؟', ['sara,', 'sara', 'sara.', 'sara؟']],
  ['(@sara)', ['sara)', 'sara']],
  ['mail@host is not a mention', []],
  ['user_@host is not a mention', []],
  ['x1@host is not a mention', []],
  ['مرحبا@sara', []],
  ['مرحبا @sara', ['sara']],
  ['مرحبا،@sara', ['sara']],
  ['@sara @sara @sara', ['sara']],
  ['@ alone', []],
  ['@@sara', ['sara']],
  ['line\n@sara', ['sara']],
  ['@سارة hi', ['سارة']],
];
