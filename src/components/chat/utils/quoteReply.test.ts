/**
 * T-2201 — the quote formatter: selected transcript text → markdown blockquote,
 * and where that block lands in the composer draft.
 * Run: NODE_ENV=test npx vitest run src/components/chat/utils/quoteReply.test.ts
 */
import { describe, expect, it } from 'vitest';

import { buildQuoteBlock, insertQuoteIntoDraft } from './quoteReply';

describe('buildQuoteBlock', () => {
  it('quotes a single Arabic line', () => {
    expect(buildQuoteBlock('  هذا هو النص المحدَّد  ')).toBe('> هذا هو النص المحدَّد');
  });

  it('quotes every line of a multi-line selection and normalises CRLF', () => {
    expect(buildQuoteBlock('السطر الأول\r\nsecond line\nالسطر 3')).toBe('> السطر الأول\n> second line\n> السطر 3');
  });

  it('keeps one blank quoted line between paragraphs, not a run of them', () => {
    expect(buildQuoteBlock('فقرة أولى\n\n\n\nفقرة ثانية')).toBe('> فقرة أولى\n>\n> فقرة ثانية');
  });

  it('returns an empty string for an empty or whitespace-only selection', () => {
    expect(buildQuoteBlock('')).toBe('');
    expect(buildQuoteBlock(' \n\t\n ')).toBe('');
  });

  it('keeps code indentation and escapes a leading ">" so it stays text, not a nested quote', () => {
    const code = 'function f() {\n    return 1;\n}\n> prompt$ ls';
    expect(buildQuoteBlock(code)).toBe('> function f() {\n>     return 1;\n> }\n> \\> prompt$ ls');
  });

  it('wraps a selected fenced code block line by line so the fence survives inside the quote', () => {
    const fenced = '```js\nconst a = 1;\n```';
    expect(buildQuoteBlock(fenced)).toBe('> ```js\n> const a = 1;\n> ```');
  });
});

describe('insertQuoteIntoDraft', () => {
  const quote = '> نص';

  it('fills an empty draft and puts the caret on the free line under the quote', () => {
    expect(insertQuoteIntoDraft('', quote, 0)).toEqual({ text: '> نص\n\n', caret: 6 });
  });

  it('appends after existing text when the caret is at the end', () => {
    const draft = 'سؤالي';
    expect(insertQuoteIntoDraft(draft, quote, draft.length)).toEqual({ text: 'سؤالي\n\n> نص\n\n', caret: 13 });
  });

  it('inserts at the caret as its own block, keeping the text after it', () => {
    const result = insertQuoteIntoDraft('قبل بعد', quote, 4);
    expect(result.text).toBe('قبل\n\n> نص\n\nبعد');
    expect(result.text.slice(result.caret)).toBe('بعد');
  });

  it('treats a missing or out-of-range caret as the end of the draft', () => {
    expect(insertQuoteIntoDraft('a', quote, null).text).toBe('a\n\n> نص\n\n');
    expect(insertQuoteIntoDraft('a', quote, 99).text).toBe('a\n\n> نص\n\n');
  });

  it('leaves the draft untouched for an empty quote', () => {
    expect(insertQuoteIntoDraft('abc', '', 1)).toEqual({ text: 'abc', caret: 1 });
  });
});
