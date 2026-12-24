/**
 * Tag scans over agy step text. Uncut steps can run to megabytes, where a lazy
 * `<tag>[\s\S]*?</tag>` regex over many unclosed openers takes minutes, so each
 * scan here moves forward only (B-2131).
 */

/** Trimmed text between the first `<tag>` and the next `</tag>`, or null. */
export function taggedText(text: string, tag: string): string | null {
  const opener = `<${tag}>`;
  const start = text.indexOf(opener);
  if (start === -1) return null;
  const end = text.indexOf(`</${tag}>`, start + opener.length);
  return end === -1 ? null : text.slice(start + opener.length, end).trim();
}

/** Finds the end of the next closing tag; calls must come with a growing `from`. */
function closerFinder(text: string, tag: string): (from: number) => number | null {
  const closer = new RegExp(`</\\s*${tag}\\s*>`, 'gi');
  let next = closer.exec(text);
  return (from) => {
    while (next && next.index < from) next = closer.exec(text);
    return next ? next.index + next[0].length : null;
  };
}

/**
 * Removes every `<tag …>…</tag>` pair, in any letter case. An opener without a
 * closer stays, so a tag name written in prose is kept.
 */
export function stripTaggedBlocks(text: string, tags: readonly string[]): string {
  const opener = new RegExp(`<(?:${tags.join('|')})`, 'gi');
  const finders = tags.map((tag) => ({ name: `<${tag.toLowerCase()}`, closerEnd: closerFinder(text, tag) }));
  const closedBlockEnd = (at: number, contentStart: number): number | null => {
    for (const { name, closerEnd } of finders) {
      const end = text.slice(at, at + name.length).toLowerCase() === name ? closerEnd(contentStart) : null;
      if (end !== null) return end;
    }
    return null;
  };
  let kept = '';
  let from = 0;
  let bracket = -1;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    if (bracket < match.index) bracket = text.indexOf('>', match.index);
    if (bracket === -1) break;
    const end = closedBlockEnd(match.index, bracket + 1);
    if (end === null) continue;
    kept += text.slice(from, match.index);
    from = end;
    opener.lastIndex = end;
  }
  return kept + text.slice(from);
}
