/** ADR-243 §1: the shared syntactic classifier (parity table for client and server). */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LEADING_HANDLE_TABLE, MAX_LEADING_HANDLES, leadingPersonHandles, startsWithPersonHandle,
} from './person-note-address.js';

test('leading handles follow the shared parity table', () => {
  for (const [text, expected] of LEADING_HANDLE_TABLE) {
    assert.deepEqual(leadingPersonHandles(text).handles, expected, JSON.stringify(text));
  }
});

test('51 leading names are too many; 50 are not', () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `@user${i}`).join(' ');
  assert.equal(leadingPersonHandles(`${names(MAX_LEADING_HANDLES)} نص`).tooMany, false);
  assert.equal(leadingPersonHandles(`${names(MAX_LEADING_HANDLES + 1)} نص`).tooMany, true);
});

test('startsWithPersonHandle is the strip trigger', () => {
  assert.equal(startsWithPersonHandle('@ayat hi'), true);
  assert.equal(startsWithPersonHandle('hi @ayat'), false);
});
