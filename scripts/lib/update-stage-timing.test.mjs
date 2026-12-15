import assert from 'node:assert/strict';
import test from 'node:test';

import {
    STAGE_MARKS, STAGES, formatStageTable, marksFromStateLog, mergeStageMarks, pickActivatorMarks, sanitizeStageMarks,
    stageDurations,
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

/* ---------------------------------------------------------- ADR-257 S0 */

const row = (marks, stage) => stageDurations(marks).find((entry) => entry.stage === stage);

test('ADR-257 S0: activator and drain marks sit in pipeline order', () => {
    const order = (name) => STAGE_MARKS.indexOf(name);
    for (const name of ['activatorFirstTickAtMs', 'idleWaitStartedAtMs', 'idleWaitEndedAtMs', 'drainStartedAtMs',
        'drainEndedAtMs']) assert.ok(order(name) >= 0, `${name} is a mark`);
    assert.ok(order('restartQueuedAtMs') < order('activatorFirstTickAtMs'));
    assert.ok(order('activatorFirstTickAtMs') < order('idleWaitStartedAtMs'));
    assert.ok(order('idleWaitStartedAtMs') < order('idleWaitEndedAtMs'));
    assert.ok(order('idleWaitEndedAtMs') < order('activationRequestedAtMs'));
    assert.ok(order('restartTriggeredAtMs') < order('drainStartedAtMs'));
    assert.ok(order('drainEndedAtMs') < order('processUpAtMs'));
});

test('ADR-257 S0: queue_wait splits into activator_wake, idle_wait and attempt_start', () => {
    const names = STAGES.map((stage) => stage.name);
    assert.equal(names.includes('queue_wait'), false);
    const waited = { sealedAtMs: BASE, activatorFirstTickAtMs: BASE + 200, idleWaitStartedAtMs: BASE + 200,
        idleWaitEndedAtMs: BASE + 5_200, activationRequestedAtMs: BASE + 5_300 };
    assert.equal(row(waited, 'activator_wake').ms, 200);
    assert.equal(row(waited, 'idle_wait').ms, 5_000);
    assert.equal(row(waited, 'attempt_start').ms, 100);
    const idle = { sealedAtMs: BASE, activatorFirstTickAtMs: BASE + 150, activationRequestedAtMs: BASE + 170 };
    assert.equal(row(idle, 'idle_wait').ms, 0, 'no waiting verdict is a zero wait, not an unknown one');
    assert.equal(row(idle, 'attempt_start').ms, 20, 'the attempt starts at the first tick when nothing waited');
    assert.equal(row({ sealedAtMs: BASE }, 'idle_wait').ms, null, 'no activator tick: unknown');
});

test('ADR-257 S0: actual_update removes the session hold, the idle wait and a session drain only', () => {
    const marks = { acceptedAtMs: BASE, activatorFirstTickAtMs: BASE + 9_000, idleWaitStartedAtMs: BASE + 9_000,
        idleWaitEndedAtMs: BASE + 15_000, drainStartedAtMs: BASE + 20_000, drainEndedAtMs: BASE + 23_000,
        activatedAtMs: BASE + 40_000, awaitingSessionsMs: 4_000, drainedSessions: true };
    assert.equal(row(marks, 'click_to_activated').ms, 40_000);
    assert.equal(row(marks, 'drain').ms, 3_000);
    assert.equal(row(marks, 'actual_update').ms, 40_000 - 4_000 - 6_000 - 3_000);
    const { drainedSessions: _flag, ...undrained } = marks;
    assert.equal(row(undrained, 'actual_update').ms, 40_000 - 4_000 - 6_000, 'a drain with no session is work');
    assert.equal(row({ acceptedAtMs: BASE, activatedAtMs: BASE + 12_000 }, 'actual_update').ms, 12_000,
        'without wait marks nothing is subtracted');
    assert.equal(row({ acceptedAtMs: BASE }, 'actual_update').ms, null);
    assert.equal(row(marks, 'actual_update').total, true);
});

test('ADR-257 S0: the awaiting-sessions span and the drain flag survive sanitize and merge', () => {
    assert.deepEqual(sanitizeStageMarks({ awaitingSessionsMs: 12, drainedSessions: true, awaitingSessionsMs2: 1 }),
        { awaitingSessionsMs: 12, drainedSessions: true });
    assert.deepEqual(sanitizeStageMarks({ awaitingSessionsMs: -1, drainedSessions: 1 }), {});
    assert.deepEqual(mergeStageMarks({ awaitingSessionsMs: 5 }, { awaitingSessionsMs: 9 }), { awaitingSessionsMs: 5 });
});

test('ADR-257 S0: the click mark and the session hold come from the millisecond state log', () => {
    const createdAt = '2026-12-14 20:59:12';
    const created = Date.parse('2026-12-14T20:59:12Z');
    assert.deepEqual(marksFromStateLog([
        { state: 'awaiting_sessions', enteredAtMs: created + 437 },
        { state: 'accepted', enteredAtMs: created + 4_437 },
        { state: 'resolving', enteredAtMs: created + 4_500 },
    ], createdAt), { acceptedAtMs: created + 437, awaitingSessionsMs: 4_000 });
    assert.deepEqual(marksFromStateLog([{ state: 'accepted', enteredAtMs: created + 999 }], createdAt),
        { acceptedAtMs: created + 999, awaitingSessionsMs: 0 });
    assert.deepEqual(marksFromStateLog([{ state: 'accepted', enteredAtMs: created + 5_000 }], createdAt),
        { acceptedAtMs: created, awaitingSessionsMs: 0 }, 'a first entry from another second is not the click');
    assert.deepEqual(marksFromStateLog([], createdAt), { acceptedAtMs: created, awaitingSessionsMs: 0 });
    assert.deepEqual(marksFromStateLog(null, null), {});
    assert.deepEqual(marksFromStateLog([{ state: 'awaiting_sessions', enteredAtMs: created + 1 }], createdAt),
        { acceptedAtMs: created + 1 }, 'a hold that has not ended has no span yet');
});

test('ADR-257 S0: only activator marks taken no later than the request are accepted from the activator', () => {
    assert.deepEqual(pickActivatorMarks({ activatorFirstTickAtMs: 10, idleWaitStartedAtMs: 20, idleWaitEndedAtMs: 31,
        gateClosedAtMs: 5, idleAtMs: 3 }, 30), { activatorFirstTickAtMs: 10, idleWaitStartedAtMs: 20 });
    assert.deepEqual(pickActivatorMarks(null, 30), {});
    assert.deepEqual(pickActivatorMarks({ activatorFirstTickAtMs: '10' }, 30), {});
});
