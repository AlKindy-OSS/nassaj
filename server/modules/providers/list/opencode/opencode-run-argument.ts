/** OpenCode's `run` quoting of one argument: `"…"` with each `"` as `\"`. */
const quoteOpenCodeRunArgument = (text: string): string => `"${text.replace(/"/g, '\\"')}"`;

/**
 * B-1750: `opencode run` stores an argument that holds a space as `"…"`, with
 * each inner `"` written `\"` and backslashes left as they are. This is the
 * exact inverse: the text is unwrapped only when quoting the result again
 * reproduces it byte for byte, so a user's own backslashes survive and text
 * OpenCode did not wrap is returned unchanged. JSON decoding is wrong here: it
 * throws on raw newlines and would rewrite `\n` or `\\` the user typed.
 */
export const unwrapOpenCodeRunArgument = (value: string): string => {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  const inner = value.slice(1, -1).replace(/\\"/g, '"');
  return inner.includes(' ') && quoteOpenCodeRunArgument(inner) === value ? inner : value;
};
