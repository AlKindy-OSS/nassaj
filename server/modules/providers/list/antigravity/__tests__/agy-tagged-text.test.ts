/** B-2131: the forward-only tag scans remove exactly what the former regexes removed, in linear time. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { stripTaggedBlocks, taggedText } from '@/modules/providers/list/antigravity/agy-tagged-text.js';
import { extractAgyUserRequest, promptCarriesInstructions } from '@/modules/providers/list/antigravity/agy-user-request.js';

const TAGS = ['aa', 'aab', 'B_c'];
const PIECES = ['<aa>', '<aa ', '<AA x="1">', '<aab>', '</aa>', '</ aA\n>', '</aab>', '<B_c>', '</b_c >', '</aa', '>', '<', ' ', '\n', 'word', '\u00a0'];

/** Repeatable pseudo-random strings of tag fragments. */
function* samples(count: number): Generator<string> {
  let seed = 7;
  const next = (limit: number) => { seed = (seed * 48271) % 2147483647; return seed % limit; };
  for (let i = 0; i < count; i += 1) {
    yield Array.from({ length: 1 + next(14) }, () => PIECES[next(PIECES.length)]).join('');
  }
}

test('same results as the regexes they replace', () => {
  const blocks = new RegExp(TAGS.map((tag) => `<${tag}[^>]*>[\\s\\S]*?<\\/\\s*${tag}\\s*>`).join('|'), 'gi');
  let removed = 0;
  for (const text of samples(20_000)) {
    const expected = text.replace(blocks, '');
    if (expected !== text) removed += 1;
    assert.equal(stripTaggedBlocks(text, TAGS), expected, JSON.stringify(text));
    assert.equal(taggedText(text, 'aa'), /<aa>\s*([\s\S]*?)\s*<\/aa>/.exec(text)?.[1] ?? null, JSON.stringify(text));
  }
  assert.ok(removed > 1000, 'the samples exercise removal');
});

test('a megabyte of unclosed openers or spaces is read quickly', () => {
  const size = 1_000_000;
  const fill = (piece: string) => piece.repeat(Math.ceil(size / piece.length));
  const cutPrompt = '<nassaj_document_sharing>\n\n<truncated 5 bytes>\n';
  const started = performance.now();
  for (const text of [
    fill('<instructions>\n'), fill('<instructions '), fill('<USER_REQUEST>\n'), `<USER_REQUEST>x${fill(' ')}`,
    `${cutPrompt}${fill('x')}<instructions>\n${fill('\n</instructions>\n\n')}`,
  ]) extractAgyUserRequest({ content: text, truncated_fields: ['content'] });
  taggedText(fill('<RESULT>\n'), 'RESULT');
  // The former regexes needed minutes; the margin is for a loaded machine.
  assert.ok(performance.now() - started < 5000);
});

test('a prompt still cut counts as instructed only when it starts with the sharing block', () => {
  const cut = { truncated_fields: ['content'] };
  const sharing = '<USER_REQUEST>\n<nassaj_document_sharing>\nx';
  assert.equal(promptCarriesInstructions({ content: sharing, ...cut }), true);
  assert.equal(promptCarriesInstructions({ content: sharing, truncated_fields: [] }), false);
  assert.equal(promptCarriesInstructions({ content: sharing, truncated_fields: ['thinking'] }), false);
  assert.equal(promptCarriesInstructions({ content: `<USER_REQUEST>\nwhat is\n${sharing}`, ...cut }), false);
  assert.equal(promptCarriesInstructions({ content: '<USER_REQUEST>\nmy own prompt\n</instructions>', ...cut }), false);
  assert.equal(promptCarriesInstructions({ content: '<instructions>\nx' }), true);
  assert.equal(promptCarriesInstructions({ ...cut }), false);
});

test('the instructions tag counts only behind a prefix Nassaj wrote, in every order it has used', () => {
  const block = '<instructions>\nrules\n</instructions>\n\nask';
  const coordination = '<coordination>\nx\n</coordination>\n\n';
  for (const sent of [block, `${coordination}${block}`, `<nassaj_document_sharing>\nx\n</nassaj_document_sharing>\n\n${coordination}${block}`]) {
    assert.equal(promptCarriesInstructions({ content: `<USER_REQUEST>\n${sent}\n</USER_REQUEST>` }), true, sent);
  }
  for (const typed of ['what is <instructions>?', '<instructions> is a tag', `see\n${block}`, `${coordination}ask`]) {
    assert.equal(promptCarriesInstructions({ content: `<USER_REQUEST>\n${typed}\n</USER_REQUEST>` }), false, typed);
  }
});
