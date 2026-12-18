/**
 * B-2024: `isSameUser` lives in a dependency-free module so every launcher
 * that reaches execution-limits does not also load the display secret masker
 * and its secret-path-guard tree.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { isSameUser } from './same-user.js';

test('isSameUser compares present ids by string value', () => {
  assert.equal(isSameUser(7, '7'), true);
  assert.equal(isSameUser('a', 'a'), true);
  assert.equal(isSameUser('a', 'b'), false);
});

test('isSameUser rejects a missing id on either side', () => {
  assert.equal(isSameUser(null, null), false);
  assert.equal(isSameUser(undefined, undefined), false);
  assert.equal(isSameUser(1, null), false);
  assert.equal(isSameUser(undefined, 1), false);
});

test('same-user and execution-limits import nothing from the secret masker tree', () => {
  const own = readFileSync(new URL('./same-user.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(own, /^\s*import\s/m);
  const limits = readFileSync(new URL('../services/execution-limits.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(limits, /display-secret-mask|secret-path-guard/);
});
