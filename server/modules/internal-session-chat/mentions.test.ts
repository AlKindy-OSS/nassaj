/** ADR-238 §1 token rule and §3 excerpt: pure functions, no database. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_MENTIONS, mentionCandidates } from './mentions.js';
import { notificationExcerpt } from './notifications.js';

/** One table of bodies; the client parity test for splitMentions should mirror these rows. */
const MENTION_TOKEN_TABLE: ReadonlyArray<[string, string[]]> = [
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

test('the token rule yields the written name and the punctuation-stripped name, in order, deduped', () => {
  for (const [body, expected] of MENTION_TOKEN_TABLE) {
    assert.deepEqual(mentionCandidates(body), expected, body);
  }
});

test('at most MAX_MENTIONS distinct tokens are read, first ones win', () => {
  const names = Array.from({ length: MAX_MENTIONS + 1 }, (_, index) => `@n${index}`).join(' ');
  const candidates = mentionCandidates(names);
  assert.equal(MAX_MENTIONS, 50);
  assert.equal(candidates.length, 50);
  assert.equal(candidates[0], 'n0');
  assert.equal(candidates.includes('n50'), false);
});

test('B-1873: the cap counts tokens, not names — 50 punctuated tokens keep all 100 names', () => {
  const body = Array.from({ length: MAX_MENTIONS }, (_, index) => `@n${index},`).join(' ');
  const candidates = mentionCandidates(body);
  assert.equal(candidates.length, 2 * MAX_MENTIONS);
  assert.ok(candidates.includes('n49,') && candidates.includes('n49'), 'the 50th token is read');
  assert.deepEqual(mentionCandidates(`${body} @late`).includes('late'), false, 'the 51st token is not');
});

test('B-1873: a repeated token does not use another slot', () => {
  const repeats = Array.from({ length: MAX_MENTIONS + 5 }, () => '@sara').join(' ');
  assert.deepEqual(mentionCandidates(`${repeats} @bob`), ['sara', 'bob']);
});

test('B-1873: names keep their case; the fold is left to SQL', () => {
  assert.deepEqual(mentionCandidates('@Sara @sara'), ['Sara', 'sara']);
});

test('the excerpt strips bidi controls, collapses whitespace and cuts at 140 graphemes', () => {
  assert.equal(notificationExcerpt('  a‮b⁦c⁩  \n\n d '), 'abc d');
  const family = '👨‍👩‍👧';
  const long = family.repeat(200);
  const cut = notificationExcerpt(long);
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(cut)];
  assert.equal(graphemes.length, 141, '140 graphemes plus the ellipsis');
  assert.equal(cut.endsWith('…'), true);
  assert.equal(cut.startsWith(family), true, 'never cuts inside a grapheme cluster');
  assert.equal(notificationExcerpt('x'.repeat(140)), 'x'.repeat(140), 'exactly 140 is not cut');
});
