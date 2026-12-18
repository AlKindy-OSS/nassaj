/**
 * ADR-259 D4: the sweep state parses strictly and fails closed — anything out of
 * shape reads as a fresh dry-run state and is flagged corrupt.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { emptySweepState, parseSweepState } from './retention-sweep-state.js';

const run = {
  at: '2026-12-17T12:00:00.000Z', outcome: 'completed', retentionDays: 30, eligible: 2, deleted: 2,
  deletedByProvider: { claude: 2 }, skippedFreshFile: 0, skipped: {}, failed: 0, stopReason: null,
};
const armed = { v: 1, armedForDays: 30, armedBy: 1, armedAt: run.at, disarmReason: null, lastRun: run, notified: ['first_run:30'] };

test('absent → dry run, not corrupt', () => {
  assert.deepEqual(parseSweepState(null), { state: emptySweepState(), corrupt: false });
  assert.equal(emptySweepState().armedForDays, null);
});

test('a well-formed armed state round-trips', () => {
  const parsed = parseSweepState(JSON.stringify(armed));
  assert.equal(parsed.corrupt, false);
  assert.deepEqual(parsed.state, armed);
});

test('every malformed shape is corrupt and reads as dry run', () => {
  const cases: unknown[] = [
    '{not json', 'null', '[]', JSON.stringify({ ...armed, v: 2 }), JSON.stringify({ ...armed, armedForDays: 'thirty' }),
    JSON.stringify({ ...armed, armedForDays: 6 }), JSON.stringify({ ...armed, armedForDays: 366 }),
    JSON.stringify({ ...armed, disarmReason: 'whim' }), JSON.stringify({ ...armed, notified: 'x' }),
    JSON.stringify({ ...armed, lastRun: { ...run, outcome: 'exploded' } }),
    JSON.stringify({ ...armed, lastRun: { ...run, at: 'yesterday' } }),
    JSON.stringify({ ...armed, lastRun: { ...run, deletedByProvider: { claude: -1 } } }),
  ];
  for (const raw of cases) {
    const parsed = parseSweepState(raw as string);
    assert.equal(parsed.corrupt, true, String(raw));
    assert.equal(parsed.state.armedForDays, null, String(raw));
  }
});
