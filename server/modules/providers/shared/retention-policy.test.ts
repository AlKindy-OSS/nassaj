/**
 * ADR-259 D2/D3/D5: the one definition of "expired", its clock, the store coverage
 * table and the run cap. Pure functions; edge cases and refusals first.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DAY_MS, isFileOlderThan, isRetentionEligible, parseRetentionDays, parseStoredTimestamp, RETENTION_STORE_COVERAGE,
  retentionCutoffMs, retentionRunCap, retentionStoreClassOf, retentionVerdict, sessionClockMs, type RetentionFacts,
} from './retention-policy.js';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const CUTOFF = retentionCutoffMs(NOW, 30);
const old = '2026-10-01 08:00:00';
const facts = (overrides: Partial<RetentionFacts> = {}): RetentionFacts => ({
  provider: 'claude', updated_at: old, created_at: old, jsonl_path: '/x/a.jsonl',
  starred: false, busy: false, scheduled: false, ...overrides,
});

test('parseRetentionDays: absent → fallback, corrupt or out of bounds → throws (never shorter)', () => {
  assert.equal(parseRetentionDays(null), 30);
  assert.equal(parseRetentionDays('365'), 365);
  for (const bad of ['3x', '6', '366', '30.0', ' 30', '']) assert.throws(() => parseRetentionDays(bad), bad);
});

test('parseStoredTimestamp: SQLite UTC and ISO forms; absent is null; garbage is NaN', () => {
  assert.equal(parseStoredTimestamp('2026-12-17 12:00:00'), NOW);
  assert.equal(parseStoredTimestamp('2026-12-17T12:00:00.000Z'), NOW);
  assert.equal(parseStoredTimestamp(null), null);
  assert.equal(parseStoredTimestamp(''), null);
  assert.ok(Number.isNaN(parseStoredTimestamp('yesterday')));
});

test('sessionClockMs: max(updated_at, created_at); one unparseable value makes it badDate', () => {
  assert.equal(sessionClockMs({ updated_at: '2026-12-01 00:00:00', created_at: '2026-12-17 12:00:00' }), NOW);
  assert.equal(sessionClockMs({ updated_at: '2026-12-17 12:00:00', created_at: null }), NOW);
  assert.equal(sessionClockMs({ updated_at: 'bad', created_at: '2026-12-17 12:00:00' }), null);
  assert.equal(sessionClockMs({ updated_at: null, created_at: null }), null);
});

test('retentionVerdict: the rules in order, one reason each', () => {
  assert.equal(retentionVerdict(facts(), CUTOFF), 'eligible');
  assert.equal(retentionVerdict(facts({ updated_at: 'bad' }), CUTOFF), 'badDate');
  assert.equal(retentionVerdict(facts({ created_at: '2026-12-16 00:00:00' }), CUTOFF), 'young', 'a later created_at counts');
  assert.equal(retentionVerdict(facts({ starred: true, busy: true }), CUTOFF), 'starred');
  assert.equal(retentionVerdict(facts({ busy: true }), CUTOFF), 'busy');
  assert.equal(retentionVerdict(facts({ scheduled: true }), CUTOFF), 'scheduled');
  assert.equal(retentionVerdict(facts({ provider: 'cursor' }), CUTOFF), 'storeBlocked');
  assert.equal(retentionVerdict(facts({ provider: 'sakana' }), CUTOFF), 'storeBlocked');
  assert.equal(retentionVerdict(facts({ provider: 'something-new' }), CUTOFF), 'storeBlocked', 'unknown is never deleted');
  assert.equal(retentionVerdict(facts({ provider: 'hermes', jsonl_path: '' }), CUTOFF), 'noStore');
  assert.equal(retentionVerdict(facts({ provider: 'kimi', jsonl_path: '   ' }), CUTOFF), 'noStore');
  assert.equal(retentionVerdict(facts({ provider: 'opencode', jsonl_path: null }), CUTOFF), 'eligible');
  assert.equal(isRetentionEligible(facts({ updated_at: new Date(CUTOFF).toISOString(),
    created_at: new Date(CUTOFF).toISOString() }), CUTOFF), false, 'exactly at the cutoff is not older');
});

test('coverage: every harness classified; only cursor and sakana blocked; opencode by CLI', () => {
  assert.deepEqual(Object.keys(RETENTION_STORE_COVERAGE).sort(), [
    'antigravity', 'claude', 'codex', 'cursor', 'deepseek', 'dsh', 'glm', 'hermes', 'kimi', 'opencode', 'qwen', 'sakana',
  ]);
  assert.equal(retentionStoreClassOf('opencode'), 'opencode_cli');
  assert.equal(retentionStoreClassOf(null), 'blocked');
  assert.deepEqual(Object.entries(RETENTION_STORE_COVERAGE).filter(([, c]) => c === 'blocked').map(([p]) => p).sort(),
    ['cursor', 'sakana']);
});

test('isFileOlderThan: max(mtime, ctime) must be older; unknown times never are', () => {
  const oldMs = CUTOFF - DAY_MS;
  assert.equal(isFileOlderThan({ mtimeMs: oldMs, ctimeMs: oldMs }, CUTOFF), true);
  assert.equal(isFileOlderThan({ mtimeMs: oldMs, ctimeMs: NOW }, CUTOFF), false, 'a restore sets ctime to today');
  assert.equal(isFileOlderThan({ mtimeMs: NOW, ctimeMs: oldMs }, CUTOFF), false);
  assert.equal(isFileOlderThan(null, CUTOFF), false);
  assert.equal(isFileOlderThan({ mtimeMs: Number.NaN, ctimeMs: oldMs }, CUTOFF), false);
});

test('retentionRunCap: max(50, ceil(total × max(0.10, 3 / D)))', () => {
  assert.equal(retentionRunCap(575, 365), 58, 'the measured host');
  assert.equal(retentionRunCap(10, 365), 50, 'small installs keep the absolute floor');
  assert.equal(retentionRunCap(1000, 7), 429, '3/D dominates at short periods');
  assert.equal(retentionRunCap(1000, 30), 100);
});
