/**
 * ADR-239 §4 (M6): the one code-exclusion rule for main-chat mentions. The
 * server (notification) and the client (bubble highlight) both import this
 * module, so the table below is the parity table by construction.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MENTION_CODE_TABLE, MENTION_TOKEN_SOURCE, personMentionTokens, stripCodeForMentions,
} from './mention-code.js';

test('person tokens skip fenced blocks, inline code, paths and calls (shared parity table)', () => {
  for (const [text, expected] of MENTION_CODE_TABLE) {
    assert.deepEqual(personMentionTokens(text), expected, JSON.stringify(text));
  }
});

test('the table covers decorators, @types/x, pasted logs and an unclosed fence', () => {
  const inputs = MENTION_CODE_TABLE.map(([text]) => text).join('\n');
  for (const needle of ['@Injectable()', '@types/node', '~~~', '```', 'ERROR', '`']) {
    assert.ok(inputs.includes(needle), needle);
  }
});

test('stripping is length-preserving and never joins a token to code', () => {
  assert.equal(stripCodeForMentions('a `x` b'), 'a     b');
  assert.equal(stripCodeForMentions('```\n@x\n```\nok').length, '```\n@x\n```\nok'.length);
  assert.equal(stripCodeForMentions('`x`@sara').includes(' @sara'), true);
  assert.equal(stripCodeForMentions('no code @sara'), 'no code @sara');
});

test('the token source is the ADR-238 rule', () => {
  assert.equal(MENTION_TOKEN_SOURCE, '(?<![\\p{L}\\p{N}_])@([^\\s@]+)');
});
