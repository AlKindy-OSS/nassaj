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
  assert.equal(confirmPhraseMatches('احذف ٣ محادثة', bulkDeletePhrases(3).ar), true);
  assert.equal(confirmPhraseMatches('delete 3 conversations', bulkDeletePhrases(4).en), false);
  assert.equal(confirmPhraseMatches('delete 9 conversations older than 30 days', retentionRunPhrases(9, 30).en), true);
});
