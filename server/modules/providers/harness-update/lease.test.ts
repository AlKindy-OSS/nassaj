// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  _resetHarnessLeases,
  acquireHarnessLease,
  activeHarnessJobId,
  isHarnessLeased,
  releaseHarnessLease,
} from './lease.js';

test('single-flight: a second acquire for the same harness conflicts', () => {
  _resetHarnessLeases();
  const first = acquireHarnessLease('kimi', 'job-1', 'harness-update');
  assert.ok('lease' in first);
  assert.equal(isHarnessLeased('kimi'), true);
  assert.equal(activeHarnessJobId('kimi'), 'job-1');

  const second = acquireHarnessLease('kimi', 'job-2', 'harness-update');
  assert.deepEqual(second, { conflict: 'job-1' });
});

test('different harnesses hold independent leases', () => {
  _resetHarnessLeases();
  assert.ok('lease' in acquireHarnessLease('kimi', 'a', 'harness-update'));
  assert.ok('lease' in acquireHarnessLease('qwen', 'b', 'harness-update'));
  assert.equal(isHarnessLeased('kimi'), true);
  assert.equal(isHarnessLeased('qwen'), true);
});

test('release only frees when the holder matches (idempotent)', () => {
  _resetHarnessLeases();
  acquireHarnessLease('antigravity', 'owner', 'harness-update');
  releaseHarnessLease('antigravity', 'someone-else');
  assert.equal(isHarnessLeased('antigravity'), true); // not released by a non-owner
  releaseHarnessLease('antigravity', 'owner');
  assert.equal(isHarnessLeased('antigravity'), false);
  releaseHarnessLease('antigravity', 'owner'); // no-op, no throw
  assert.equal(activeHarnessJobId('antigravity'), null);
});
