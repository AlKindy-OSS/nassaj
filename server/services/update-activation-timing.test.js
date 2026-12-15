import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { recordActivatedStageTimings } from './update-activation-timing.js';

const BASE = Date.parse('2026-12-12T10:00:00Z');
const identity = { jobId: 'job-9', transactionId: 'update-tx-9', activationIdentitySha256: 'a'.repeat(64) };

function fakeJobs(receipts) {
    const appended = [];
    return {
        appended,
        listReceipts: () => receipts,
        appendActivationReceipt(scope, phase, kind, facts) {
            appended.push({ scope, phase, kind, facts });
            return { sequence: receipts.length + appended.length, workerFence: 3, factsJson: JSON.stringify(facts), factsSha256: 'f'.repeat(64) };
        },
    };
}

const workerMetrics = {
    job_id: 'job-9', phase: 'restart_queued', kind: 'done',
    facts_json: JSON.stringify({ interventionsRequired: 0, automaticRepairs: 0, intervention: null, downtimeMs: null,
        reachedManual: false, stageTimings: { acceptedAtMs: BASE, resolvedAtMs: BASE + 3000, sealedAtMs: BASE + 9000 } }),
};
const completion = {
    job_id: 'job-9', phase: 'runtime_verifying', kind: 'done',
    facts_json: JSON.stringify({ runtimeIdentities: { client: { sha256: 'c'.repeat(64), files: 1 } } }),
};

test('ADR-252 S0: the activated receipt carries this job\'s downtime and the full stage table', () => {
    const jobs = fakeJobs([workerMetrics, completion]);
    const facts = recordActivatedStageTimings({
        jobs, identity,
        activationMarks: { activationRequestedAtMs: BASE + 10_000, gateClosedAtMs: BASE + 17_000, restartTriggeredAtMs: BASE + 60_000 },
        postBootMarks: { processUpAtMs: BASE + 62_000, runtimeVerifiedAtMs: BASE + 72_000, gateOpenedAtMs: BASE + 72_100, activatedAtMs: BASE + 72_200 },
        gateStatus: { transactionId: 'update-tx-9', metrics: { downtimeMs: 55_100, interventionsRequired: 0, automaticRepairs: 0 } },
    });
    assert.equal(jobs.appended.length, 1);
    const [written] = jobs.appended;
    assert.equal(written.phase, 'activated');
    assert.equal(written.kind, 'done');
    assert.equal(written.facts.downtimeMs, 55_100, 'the window this job closed and opened');
    assert.equal(written.facts.stageTimings.acceptedAtMs, BASE, 'worker marks travel from the queued receipt');
    assert.equal(written.facts.stageTimings.restartTriggeredAtMs, BASE + 60_000);
    assert.equal(written.facts.stageDurationsMs.click_to_activated, 72_200);
    assert.equal(written.facts.stageDurationsMs.resolve, 3000);
    assert.equal(written.facts.stageDurationsMs.validate, null, 'an absent mark is unknown, never zero');
    // Identity facts are untouched: the completion receipt is not rewritten and
    // the timing facts never sit inside runtimeIdentities.
    assert.equal('runtimeIdentities' in written.facts, false);
    assert.equal(facts, written.facts);
});

test('another transaction\'s gate window is never reported as this job\'s downtime', () => {
    const jobs = fakeJobs([workerMetrics]);
    recordActivatedStageTimings({
        jobs, identity, activationMarks: {}, postBootMarks: { activatedAtMs: BASE + 1 },
        gateStatus: { transactionId: 'update-other', metrics: { downtimeMs: 1_234 } },
    });
    assert.equal(jobs.appended[0].facts.downtimeMs, null);
});

test('measurement never fails activation: a throwing repository returns null', () => {
    const jobs = { listReceipts: () => { throw new Error('db gone'); }, appendActivationReceipt: () => { throw new Error('db gone'); } };
    assert.equal(recordActivatedStageTimings({ jobs, identity, activationMarks: {}, postBootMarks: {}, gateStatus: null }), null);
});

test('the receipt is mirrored to the durable receipt directory when one is configured', () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || '/var/tmp', 'activated-mirror-'));
    try {
        const jobs = fakeJobs([workerMetrics]);
        recordActivatedStageTimings({ jobs, identity, activationMarks: {}, postBootMarks: {}, gateStatus: null, receiptRoot: root });
        const files = fs.readdirSync(root);
        assert.equal(files.length, 1);
        const mirrored = JSON.parse(fs.readFileSync(path.join(root, files[0]), 'utf8'));
        assert.equal(mirrored.schemaVersion, 2, 'the mirror schema is unchanged');
        assert.equal(mirrored.phase, 'activated');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ADR-257 S0: the activated receipt carries actual_update; activator, drain and hold facts stay out of identities', () => {
    const queued = { ...workerMetrics, facts_json: JSON.stringify({ downtimeMs: null, stageTimings: {
        acceptedAtMs: BASE, sealedAtMs: BASE + 9_000, awaitingSessionsMs: 2_000 } }) };
    const jobs = fakeJobs([queued, completion]);
    recordActivatedStageTimings({
        jobs, identity,
        activationMarks: { activatorFirstTickAtMs: BASE + 9_100, idleWaitStartedAtMs: BASE + 9_100,
            idleWaitEndedAtMs: BASE + 15_100, activationRequestedAtMs: BASE + 15_200,
            drainStartedAtMs: BASE + 20_000, drainEndedAtMs: BASE + 24_000, drainedSessions: true },
        postBootMarks: { processUpAtMs: BASE + 25_000, activatedAtMs: BASE + 40_000 },
        gateStatus: null,
    });
    const [written] = jobs.appended;
    assert.equal(written.facts.stageDurationsMs.click_to_activated, 40_000);
    assert.equal(written.facts.stageDurationsMs.idle_wait, 6_000);
    assert.equal(written.facts.stageDurationsMs.actual_update, 40_000 - 2_000 - 6_000 - 4_000);
    assert.equal(written.facts.stageTimings.awaitingSessionsMs, 2_000);
    assert.equal(written.facts.stageTimings.drainedSessions, true);
    assert.equal('runtimeIdentities' in written.facts, false);
    assert.equal(JSON.stringify(JSON.parse(completion.facts_json).runtimeIdentities).includes('AtMs'), false);
});
