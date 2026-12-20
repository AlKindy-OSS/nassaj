/**
 * T-2201 — quoting part of a message back into the composer.
 *
 * A quote is plain markdown in the draft: a `>` blockquote. Keeping it in the
 * text (not a separate attachment) means the outbox, steering and every
 * provider carry it as ordinary message text, and the agent reads it the way it
 * reads any quoted passage. Idea ported from upstream claudecodeui PR #1966.
 */

/** Quotes selected text line by line as a markdown blockquote; '' for an empty selection. */
export function buildQuoteBlock(selectedText: string): string {
  const lines = selectedText.replace(/\r\n?/g, '\n').trim().split('\n').map((line) => line.trimEnd());
  if (lines.length === 1 && !lines[0]) return '';

  const quoted: string[] = [];
  for (const line of lines) {
    // A selection across blocks carries runs of blank lines; one keeps paragraphs apart.
    if (!line && quoted[quoted.length - 1] === '>') continue;
    // A selected line that starts with `>` (a shell prompt, a diff) is text,
    // not a quote inside this one.
    quoted.push(line ? `> ${line.replace(/^( {0,3})>/, '$1\\>')}` : '>');
  }
  return quoted.join('\n');
}

export type DraftWithCaret = { text: string; caret: number };

/**
 * Inserts a quote block into the draft at the caret, as its own paragraph:
 * a blank line before it when text precedes, and a free line after it where
 * the caret is left, so the user types the answer right under the quote.
 * A missing or out-of-range caret means the end of the draft.
 */
export function insertQuoteIntoDraft(draft: string, quoteBlock: string, caret: number | null): DraftWithCaret {
  const at = caret === null || caret < 0 || caret > draft.length ? draft.length : caret;
  if (!quoteBlock) return { text: draft, caret: at };

  const before = draft.slice(0, at).trimEnd();
  const after = draft.slice(at).trimStart();
  const head = `${before ? `${before}\n\n` : ''}${quoteBlock}\n\n`;
  return { text: head + after, caret: head.length };
}
