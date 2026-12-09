/** ADR-249 §9: scheduled messages carry the kept excerpt ids; excerpt refusals are not retried. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { verdictFromTerminal } from './scheduled-messages.dispatch.js';
import { normalizeScheduledOptions, ScheduledMessageError } from './scheduled-messages.service.js';

const ID = '22222222-2222-4222-8222-222222222222';

test('excerptInclude is stored from scheduling time, bounded and id-shaped', () => {
  assert.deepEqual(normalizeScheduledOptions({ mode: 'chat', excerptInclude: [ID, ID, 'ses_abc'] }),
    { mode: 'chat', excerptInclude: [ID, 'ses_abc'] });
  for (const bad of ['x', [1], ['bad id'], [ID, 'a', 'b', 'c']]) {
    assert.throws(() => normalizeScheduledOptions({ excerptInclude: bad }),
      (error: unknown) => error instanceof ScheduledMessageError && error.code === 'invalid_excerptInclude');
  }
});

test('a permanent excerpt refusal at fire time is not retryable; excerpt_unavailable is', () => {
  for (const code of ['excerpt_not_same_project', 'excerpt_masking_disabled', 'excerpt_too_large',
    'excerpt_access_revoked', 'excerpt_sender_not_allowed', 'invalid_excerpt_include']) {
    assert.deepEqual(verdictFromTerminal({ kind: 'complete', success: false, notStarted: true, code }),
      { success: false, retryable: false, errorCode: code });
  }
  assert.equal(verdictFromTerminal({ kind: 'complete', success: false, notStarted: true, code: 'excerpt_unavailable' })
    .retryable, true);
});
