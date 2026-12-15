import assert from 'node:assert/strict';
import test from 'node:test';

import {
    ACTUAL_UPDATE_BUDGET_MS, LIVE_FIGURES, adjustedActualUpdate, judgeCarryHop, judgeRuns, readStepDurations,
} from './actual-update-acceptance.mjs';

const BASE = Date.parse('2026-12-15T10:00:00Z');
const timingLine = (scope, step, durationMs) => JSON.stringify({
    component: 'update-timing', scope, step, event: 'end', at: '2026-12-15T10:00:00.000Z', durationMs, ok: true,
});
const LOG = [
    `2026-12-15T10:00:00: ${timingLine('server-startup', 'initialize_database', 400)}`,
    timingLine('update-worker', 'resolve_release_identity', 150),
    'plain text line { not json',
    JSON.stringify({ component: 'update-timing', scope: 'update-worker', step: 'resolve_release_identity', event: 'start' }),
    timingLine('update-worker', 'resolve_release_identity', 120),
].join('\n');

/** An activated receipt whose actual update is `ms`. */
const activated = (ms) => ({ stageTimings: { acceptedAtMs: BASE, activatedAtMs: BASE + ms },
    stageDurationsMs: { actual_update: ms } });

test('the lab log yields the last completed duration of each scope:step', () => {
    const steps = readStepDurations(LOG);
    assert.equal(steps.get('server-startup:initialize_database'), 400);
    assert.equal(steps.get('update-worker:resolve_release_identity'), 120);
    assert.equal(steps.size, 2);
});

test('the adjusted total swaps the lab database init and remote step for the live figures', () => {
    const steps = readStepDurations(LOG);
    assert.equal(adjustedActualUpdate(10_000, steps),
        10_000 - 400 - 120 + LIVE_FIGURES.initializeDatabaseMs + LIVE_FIGURES.remoteMs);
    assert.equal(adjustedActualUpdate(10_000, new Map()), null, 'a missing lab step cannot be adjusted');
    assert.equal(adjustedActualUpdate(null, steps), null);
});

test('today\'s hop is red: no carry and an adjusted total over 15 s', () => {
    const steps = readStepDurations(LOG);
    const hop = judgeCarryHop({ activatedFacts: activated(20_000), completionFacts: {}, steps, prestage: { state: 'adopted' } });
    assert.equal(hop.verdict, 'fail');
    assert.deepEqual(hop.checks.map((check) => [check.name, check.pass]),
        [['dependency carry used', false], ['adjusted actual_update <= 15.0 s', false]]);
    assert.match(hop.table, /actual_update/);
});

test('a carried hop under the budget passes; one over it fails', () => {
    const steps = readStepDurations(LOG);
    const carried = { dependencyCarry: { used: true } };
    const fits = ACTUAL_UPDATE_BUDGET_MS - LIVE_FIGURES.initializeDatabaseMs - LIVE_FIGURES.remoteMs + 520;
    assert.equal(judgeCarryHop({ activatedFacts: activated(fits), completionFacts: carried, steps }).verdict, 'pass');
    assert.equal(judgeCarryHop({ activatedFacts: activated(fits + 1), completionFacts: carried, steps }).verdict, 'fail');
});

test('a prestage refused for resources or a hop that never activated is inconclusive, never pass', () => {
    const steps = readStepDurations(LOG);
    for (const reason of ['low_memory', 'low_disk', 'resource_busy']) {
        const hop = judgeCarryHop({ activatedFacts: activated(1), completionFacts: {}, steps,
            prestage: { state: 'waiting', notPrestagedReason: reason } });
        assert.equal(hop.verdict, 'inconclusive', reason);
    }
    assert.equal(judgeCarryHop({ activatedFacts: null, completionFacts: null, steps }).verdict, 'inconclusive');
    assert.equal(judgeCarryHop({ activatedFacts: activated(1_000), completionFacts: { dependencyCarry: { used: true } },
        steps: new Map() }).verdict, 'inconclusive', 'an unadjustable total proves nothing');
});

test('three consecutive passing runs are required; any failing run makes the scenario fail', () => {
    const pass = { verdict: 'pass' };
    const failed = { verdict: 'fail' };
    const unknown = { verdict: 'inconclusive' };
    assert.equal(judgeRuns([pass, pass, pass]).verdict, 'pass');
    assert.equal(judgeRuns([pass, pass]).verdict, 'inconclusive');
    assert.equal(judgeRuns([pass, unknown, pass, pass]).verdict, 'inconclusive');
    assert.equal(judgeRuns([pass, pass, failed]).verdict, 'fail');
    assert.equal(judgeRuns([]).verdict, 'inconclusive');
});
