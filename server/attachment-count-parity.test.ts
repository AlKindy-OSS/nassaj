/**
 * B-1933: the upload endpoint's per-request file count and the steer's file
 * ceiling are one constant, so a steer can always carry what one upload returns.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { ATTACHMENT_MAX_FILES } from '../shared/attachment-limits.js';
import { STEER_FILES_MAX } from '../shared/session-steer.contract.js';

test('the steer file ceiling is the shared attachment count', () => {
  assert.equal(STEER_FILES_MAX, ATTACHMENT_MAX_FILES);
});

test('the upload endpoint takes its count from the same shared constant', () => {
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  assert.match(source, /import \{ ATTACHMENT_MAX_FILES \} from '\.\.\/shared\/attachment-limits\.js';/u);
  assert.match(source, /^const MAX_ATTACHMENT_COUNT = ATTACHMENT_MAX_FILES;$/mu);
});
