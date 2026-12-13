import assert from 'node:assert/strict';
import test from 'node:test';

import {
    STAGE_MARKS, STAGES, formatStageTable, mergeStageMarks, sanitizeStageMarks, stageDurations,
} from './update-stage-timing.mjs';

const BASE = 1_765_000_000_000;

/** Marks one second apart, in pipeline order, so every stage lasts 1000 ms. */
function fullMarks() {
    return Object.fromEntries(STAGE_MARKS.map((name, index) => [name, BASE + index * 1000]));
}

test('ADR-252 S0: the marks cover every stage from the click to activated, in pipeline order', () => {
    for (const name of ['acceptedAtMs', 'resolvedAtMs', 'sealedAtMs', 'activationRequestedAtMs', 'gateClosedAtMs',
        'validatedAtMs', 'sourceAppliedAtMs', 'dbSnapshotAtMs', 'exchangedVerifiedAtMs', 'restartTriggeredAtMs',
        'processUpAtMs', 'bootVerifyStartedAtMs', 'runtimeVerifiedAtMs', 'activatedAtMs']) {
        assert.ok(STAGE_MARKS.includes(name), `${name} is a mark`);
    }
    for (const stage of STAGES) {
        assert.ok(STAGE_MARKS.indexOf(stage.from) < STAGE_MARKS.indexOf(stage.to), `${stage.name} runs forward`);
    }
});

test('stage durations are end minus start, with click→activated and the closed-gate window as totals', () => {
    const marks = fullMarks();
    const rows = stageDurations(marks);
    for (const row of rows.filter((entry) => !entry.total)) {
        const span = STAGE_MARKS.indexOf(row.to) - STAGE_MARKS.indexOf(row.from);
        assert.equal(row.ms, span * 1000, row.stage);
    }
    const total = rows.find((row) => row.stage === 'click_to_activated');
    assert.equal(total.ms, marks.activatedAtMs - marks.acceptedAtMs);
    const closed = rows.find((row) => row.stage === 'gate_closed_window');
    assert.equal(closed.ms, marks.gateOpenedAtMs - marks.gateClosedAtMs);
});

test('a missing or backwards mark yields null for its stages, never a fabricated figure', () => {
    const marks = fullMarks();
    delete marks.dbSnapshotAtMs;
    marks.processUpAtMs = marks.restartTriggeredAtMs - 5;
    const rows = Object.fromEntries(stageDurations(marks).map((row) => [row.stage, row.ms]));
    assert.equal(rows.db_snapshot, null);
    assert.equal(rows.exchange_verify, null);
    assert.equal(rows.process_swap, null);
    assert.equal(typeof rows.source_apply, 'number');
});

test('sanitize keeps known safe-integer marks only; merge never overwrites an earlier mark', () => {
    assert.deepEqual(sanitizeStageMarks({ acceptedAtMs: BASE, bogus: 1, sealedAtMs: '5', gateClosedAtMs: 1.5 }),
        { acceptedAtMs: BASE });
    assert.deepEqual(sanitizeStageMarks(null), {});
    assert.deepEqual(mergeStageMarks({ acceptedAtMs: BASE }, { acceptedAtMs: BASE + 9, sealedAtMs: BASE + 1 }),
        { acceptedAtMs: BASE, sealedAtMs: BASE + 1 });
});

test('the table prints one line per stage with seconds and leaves unknown stages visible', () => {
    const marks = fullMarks();
    delete marks.validatedAtMs;
    const text = formatStageTable(stageDurations(marks));
    assert.match(text, /click_to_activated\s+\|\s+\d+\.\d s/);
    assert.match(text, /validate\s+\|\s+—/);
});

test('ADR-252 S1 L1: the hashFallback fact survives sanitizing and merging; only `true` is kept', () => {
    assert.deepEqual(sanitizeStageMarks({ gateClosedAtMs: 5, hashFallback: true }), { gateClosedAtMs: 5, hashFallback: true });
    assert.deepEqual(sanitizeStageMarks({ hashFallback: 'yes' }), {});
    assert.deepEqual(sanitizeStageMarks({ hashFallback: false }), {});
    assert.deepEqual(mergeStageMarks({ validatedAtMs: 1 }, { hashFallback: true }), { validatedAtMs: 1, hashFallback: true });
    const rows = stageDurations({ gateClosedAtMs: 5, validatedAtMs: 9, hashFallback: true });
    assert.equal(rows.find((row) => row.stage === 'validate').ms, 4);
});

test('ADR-252 S5: T0 (idleAtMs) is a mark after restart_queued; idle_to_activated reads from it', () => {
    assert.ok(STAGE_MARKS.indexOf('idleAtMs') > STAGE_MARKS.indexOf('restartQueuedAtMs'));
    assert.ok(STAGE_MARKS.indexOf('idleAtMs') < STAGE_MARKS.indexOf('activationRequestedAtMs'));
    const marks = { idleAtMs: BASE, activatedAtMs: BASE + 26_000 };
    const row = stageDurations(marks).find((entry) => entry.stage === 'idle_to_activated');
    assert.deepEqual(row, { stage: 'idle_to_activated', from: 'idleAtMs', to: 'activatedAtMs', ms: 26_000, total: true });
    assert.equal(stageDurations({ activatedAtMs: BASE }).find((entry) => entry.stage === 'idle_to_activated').ms, null,
        'no debounced T0, no figure');
});
