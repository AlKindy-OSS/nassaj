/** ADR-241 D10: the confirm phrase normalization shared by server and client. */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bulkDeletePhrases, confirmPhraseMatches, normalizeConfirmPhrase, projectConfirmPhrase, retentionRunPhrases,
  sessionConfirmPhrase, shortSessionId,
} from './delete-confirm-phrase.js';

test('normalization strips bidi, zero-width, tatweel and diacritics, collapses spaces', () => {
  assert.equal(normalizeConfirmPhrase('‏  رحلــة​ إلى   مَكَّة ⁦x⁩ '), 'رحلة إلى مكة x');
  assert.equal(normalizeConfirmPhrase(null), '');
});

test('a usable title is the phrase; empty, too long or emoji falls back to the short id', () => {
  const id = '3f2a9c10-1111-2222-3333-444455556666';
  assert.equal(sessionConfirmPhrase('Plan trip', id), 'Plan trip');
  assert.equal(sessionConfirmPhrase('🚀 Launch', id), '3f2a9c10');
  assert.equal(sessionConfirmPhrase('‎‏', id), '3f2a9c10');
  assert.equal(sessionConfirmPhrase('x'.repeat(61), id), '3f2a9c10');
  assert.equal(shortSessionId('agy_1234567890_abcdefgh'), 'agy_12…efgh');
  assert.equal(projectConfirmPhrase('', 'abcdef0123456789'), 'abcdef01');
});

test('matching uses the same normalization on both sides and folds Arabic-Indic digits', () => {
  assert.equal(confirmPhraseMatches(' رحلة  إلى مكة ', 'رحلــة إلى مَكَّة'), true);
  assert.equal(confirmPhraseMatches('', ''), false, 'an empty phrase never confirms');
  assert.equal(confirmPhraseMatches('احذف ٣ محادثات', bulkDeletePhrases(3).ar), true);
  assert.equal(confirmPhraseMatches('delete 3 conversations', bulkDeletePhrases(4).en), false);
  assert.equal(confirmPhraseMatches('delete 9 conversations older than 30 days', retentionRunPhrases(9, 30).en), true);
});

test('B-2052: the Arabic phrases agree with the number (1, 2, 3-10, 11+, hundreds)', () => {
  const cases: Array<[number, string]> = [
    [1, 'احذف محادثة واحدة'],
    [2, 'احذف محادثتين'],
    [3, 'احذف 3 محادثات'],
    [10, 'احذف 10 محادثات'],
    [11, 'احذف 11 محادثة'],
    [99, 'احذف 99 محادثة'],
    [100, 'احذف 100 محادثة'],
    [103, 'احذف 103 محادثات'],
    [112, 'احذف 112 محادثة'],
  ];
  for (const [count, ar] of cases) assert.equal(bulkDeletePhrases(count).ar, ar, `bulk ${count}`);
  assert.equal(retentionRunPhrases(3, 30).ar, 'احذف 3 محادثات أقدم من 30 يوماً');
  assert.equal(retentionRunPhrases(1, 1).ar, 'احذف محادثة واحدة أقدم من يوم واحد');
  assert.equal(retentionRunPhrases(2, 2).ar, 'احذف محادثتين أقدم من يومين');
  assert.equal(retentionRunPhrases(12, 7).ar, 'احذف 12 محادثة أقدم من 7 أيام');
  assert.equal(retentionRunPhrases(12, 365).ar, 'احذف 12 محادثة أقدم من 365 يوماً');
  assert.equal(retentionRunPhrases(5, 100).ar, 'احذف 5 محادثات أقدم من 100 يوم');
});

test('B-2052: the typed check accepts the phrase with or without tanween and Arabic-Indic digits', () => {
  const expected = retentionRunPhrases(3, 30).ar;
  assert.equal(confirmPhraseMatches('احذف ٣ محادثات أقدم من ٣٠ يوما', expected), true);
  assert.equal(confirmPhraseMatches('احذف 3 محادثة أقدم من 30 يوما', expected), false, 'the old wrong form no longer confirms');
});
