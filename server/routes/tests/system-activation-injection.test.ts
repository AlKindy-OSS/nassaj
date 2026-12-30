/**
 * ADR-156 WI-13 (T-1728) — the 21 throws of plan table ب.2 on the IN-PROCESS
 * path, through `executeSourceUpdateActivation` in server/routes/system.js.
 *
 * Everything is real by default: a git repository, a sealed candidate, the
 * production maintenance gate, the application database and its jobs table,
 * the CAS source apply/rollback and the `mv --exchange` generation swap. A row
 * injects ONE throw where it originates on the forward path (or on the rollback
 * path, for the identity checks that stay in both directions); every other
 * effect happens for real, so the gate's exit is decided by the physical state.
 *
 * Invariants asserted for every case: the gate is never closed while it still
 * names an owner, and the job never stays in `activating` or `rollback_pending`.
 *
 * The file also carries the H1 chain (real apply failure, then real rollback
 * failure, no injection at all) and the crash-to-boot settlement of jobs.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import {
    VERSION, createActivationFixture, diskTempRoot, generationsAt, git, killedOwnerAt, readJournal, sourceState,
} from '../../services/tests/source-activation-fixture.js';

type Fixture = ReturnType<typeof createActivationFixture>;
type AnyFunction = (...args: any[]) => any;
type Handler = (original: AnyFunction, ...args: any[]) => any;

const tmpDir = fs.mkdtempSync(path.join(diskTempRoot(), 'system-activation-inject-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'db.sqlite');
process.env.JWT_SECRET ||= 'test-secret-for-system-activation-injection-0123456789';

const activationUrl = new URL('../../../scripts/lib/source-update-activation.mjs', import.meta.url).href;
const real: Record<string, AnyFunction> = await import(activationUrl);
const handlers = new Map<string, Handler>();
(mock as any).module(activationUrl, {
    exports: Object.fromEntries(Object.entries(real).map(([name, original]) => [name, (...args: any[]) => {
        const handler = handlers.get(name);
        return handler ? handler(original, ...args) : original(...args);
    }])),
});

const { closeConnection, getConnection } = await import('@/modules/database/connection.js');
const { initializeDatabase } = await import('@/modules/database/init-db.js');
const {
    sourceUpdateJobsDb, hashSourceUpdateIdempotencyKey, sourceUpdateRequestFingerprint,
} = await import('@/modules/database/repositories/source-update-jobs.db.js');
const { pendingServerActionsDb } = await import('@/modules/database/repositories/pending-server-actions.db.js');
const { deriveUpdateJobAutomaticReturn } = await import('../../services/update-job-snapshot.js');
const {
    executeSourceUpdateActivation, reconcileStrandedActivationJobs, recordHandoffDrainMark, setUpdateRouteHooks,
} = await import('../system.js');
await initializeDatabase();

const fixtures: Fixture[] = [];
after(() => {
    for (const fixture of fixtures) fixture.cleanup();
    closeConnection();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function fixture(options?: Parameters<typeof createActivationFixture>[0]) {
    const created = createActivationFixture(options);
    fixtures.push(created);
    return created;
}

let ownerId = 0;
const createdJobs: string[] = [];
/**
 * One real job bound to the fixture's transaction, at `state`. The repository
 * admits ONE active job at a time, so a job an earlier test deliberately left
 * active (the success path, a defect demonstration) is retired first; each
 * test has already asserted its own job's state by then.
 */
function job(fx: Fixture, state = 'restart_queued', transactionId = fx.transactionId) {
    ownerId ||= Number(getConnection().prepare(
        `INSERT INTO users(username, password_hash, role) VALUES ('wi13-owner', 'not-a-secret', 'owner')`,
    ).run().lastInsertRowid);
    for (const earlier of createdJobs) {
        getConnection().prepare(`UPDATE source_update_jobs SET state = 'failed'
            WHERE id = ? AND state NOT IN ('failed', 'rolled_back', 'manual_recovery_required')`).run(earlier);
    }
    const id = crypto.randomUUID();
    const strategy = 'git-checkout-v2' as const;
    const created = sourceUpdateJobsDb.createOrReuse({
        id, ownerId, expectedVersion: VERSION, strategy,
        idempotencyKeyHash: hashSourceUpdateIdempotencyKey(id),
        requestFingerprint: sourceUpdateRequestFingerprint(ownerId, VERSION, strategy),
    });
    assert.equal(created.job?.id, id, 'a fresh job, not a reused active one');
    createdJobs.push(id);
    const activationIdentitySha256 = crypto.createHash('sha256').update(id).digest('hex');
    getConnection().prepare(`UPDATE source_update_jobs SET state = ?, transaction_id = ?,
        activation_identity_sha256 = ?, release_commit = ? WHERE id = ?`)
        .run(state, transactionId, activationIdentitySha256, fx.targetCommit, id);
    return { id, activationIdentitySha256, transactionId };
}

const jobState = (id: string) => sourceUpdateJobsDb.getById(id)?.state;

function activate(fx: Fixture, created: ReturnType<typeof job>,
    options?: { requestedAtMs?: number, idleAtMs?: number, activatorMarks?: Record<string, unknown> }) {
    const row = {
        sourceUpdateJobId: created.id, sourceUpdateTransactionId: created.transactionId,
        activationIdentitySha256: created.activationIdentitySha256, releaseCommit: fx.targetCommit,
    };
    const resolved = {
        action: {
            transactionId: fx.transactionId, originalHead: fx.originalHead, targetCommit: fx.targetCommit,
            version: VERSION, manifestSha256: fx.manifestSha256, candidateRoot: fx.candidateRoot, manifestPath: fx.manifestPath,
        },
        maintenance: fx.gate,
    };
    return executeSourceUpdateActivation(row, resolved, options);
}

/** Run with `injected` handlers installed, always removing them afterwards. */
async function withInjections<T>(injected: Record<string, Handler>, body: () => Promise<T>): Promise<T> {
    for (const [name, handler] of Object.entries(injected)) handlers.set(name, handler);
    try { return await body(); } finally { handlers.clear(); }
}

const TERMINAL_JOB = new Set(['failed', 'rolled_back', 'manual_recovery_required']);

function assertSettled(fx: Fixture, jobId: string) {
    const journal = readJournal(fx);
    assert.ok(!(journal.gateClosed && journal.owner),
        `closed gate still names a live owner: state=${journal.state} phase=${journal.phase} pid=${journal.owner?.pid}`);
    const state = jobState(jobId);
    assert.ok(TERMINAL_JOB.has(state), `job stranded in ${state}`);
    return journal;
}

const before = (message: string): Handler => () => { throw new Error(message); };
const afterEffect = (message: string): Handler => (original, ...args) => { original(...args); throw new Error(message); };
const firstStepOnly = (message: string): Handler => (original, validation, injected = {}) => {
    original(validation, { ...injected, names: ['nodeModules'] });
    throw new Error(message);
};

type Expect = 'REFUSED_PRE_GATE' | 'ROLLED_BACK' | 'REOPENED_PREVIOUS' | 'DEGRADED' | 'MANUAL';
type Row = { row: number; message: string; injected: Record<string, Handler>; expect: Expect; recoveryError?: string };

const RUNTIME = 'Runtime server identity mismatch.';
/**
 * Plan table ب.2, each throw injected where it originates on the forward path.
 * ADR-252 S3: rows 1-8 (candidate validation) now run before the gate closes,
 * so they fail the job with the gate never closed.
 */
const FORWARD_ROWS: Row[] = [
    { row: 1, message: 'Unsafe activation file: candidate-manifest.json', injected: { validateCandidate: before('Unsafe activation file: candidate-manifest.json') }, expect: 'REFUSED_PRE_GATE' },
    { row: 2, message: 'Activation manifest digest mismatch.', injected: { validateCandidate: before('Activation manifest digest mismatch.') }, expect: 'REFUSED_PRE_GATE' },
    { row: 3, message: 'Activation manifest identity mismatch.', injected: { validateCandidate: before('Activation manifest identity mismatch.') }, expect: 'REFUSED_PRE_GATE' },
    { row: 4, message: 'Activation manifest path is not canonical.', injected: { validateCandidate: before('Activation manifest path is not canonical.') }, expect: 'REFUSED_PRE_GATE' },
    { row: 5, message: 'Activation candidate identity is invalid.', injected: { validateCandidate: before('Activation candidate identity is invalid.') }, expect: 'REFUSED_PRE_GATE' },
    { row: 6, message: 'Activation generations must share one filesystem.', injected: { validateCandidate: before('Activation generations must share one filesystem.') }, expect: 'REFUSED_PRE_GATE' },
    { row: 7, message: 'Activation client tree is absent from both pending and live paths.', injected: { validateCandidate: before('Activation client tree is absent from both pending and live paths.') }, expect: 'REFUSED_PRE_GATE' },
    { row: 8, message: 'Activation build provenance mismatch.', injected: { validateCandidate: before('Activation build provenance mismatch.') }, expect: 'REFUSED_PRE_GATE' },
    // Rows 9-10 only exist on the rollback of an exchange: the forward failure is a runtime mismatch.
    { row: 9, message: RUNTIME, injected: { verifyRuntimeIdentities: before(RUNTIME), rollbackGenerations: before('Rollback server previous generation identity mismatch.') }, expect: 'MANUAL', recoveryError: 'Rollback server previous generation identity mismatch.' },
    { row: 10, message: RUNTIME, injected: { verifyRuntimeIdentities: before(RUNTIME), rollbackGenerations: afterEffect('Rollback server verification failed.') }, expect: 'REOPENED_PREVIOUS', recoveryError: 'Rollback server verification failed.' },
    // Row 11 is NOT injected: an exchange that fails before its first step makes the real rollbackGenerations throw it.
    { row: 11, message: 'Activation atomic exchange failed: mv: injected before any step', injected: { exchangeGenerations: before('Activation atomic exchange failed: mv: injected before any step') }, expect: 'REOPENED_PREVIOUS', recoveryError: 'Activation rollback receipt is absent.' },
    { row: 12, message: 'Source activation gitlink change is unsupported: vendor/module', injected: { applySourceManifest: before('Source activation gitlink change is unsupported: vendor/module') }, expect: 'ROLLED_BACK' },
    { row: 13, message: 'Source activation gitlink index mismatch: vendor/module', injected: { applySourceManifest: before('Source activation gitlink index mismatch: vendor/module') }, expect: 'ROLLED_BACK' },
    { row: 14, message: 'Activation atomic exchange failed: mv: injected after nodeModules', injected: { exchangeGenerations: firstStepOnly('Activation atomic exchange failed: mv: injected after nodeModules') }, expect: 'ROLLED_BACK' },
    { row: 15, message: 'Activation server is neither pending nor already exchanged.', injected: { exchangeGenerations: before('Activation server is neither pending nor already exchanged.') }, expect: 'REOPENED_PREVIOUS', recoveryError: 'Activation rollback receipt is absent.' },
    { row: 16, message: 'Activation server verification failed after exchange.', injected: { exchangeGenerations: afterEffect('Activation server verification failed after exchange.') }, expect: 'ROLLED_BACK' },
    { row: 17, message: RUNTIME, injected: { verifyRuntimeIdentities: before(RUNTIME) }, expect: 'ROLLED_BACK' },
    // Row 18 is real and lives in its own test below; row 21 too.
    { row: 19, message: 'Source activation CAS mismatch: shipped.txt', injected: { applySourceManifest: before('Source activation CAS mismatch: shipped.txt') }, expect: 'ROLLED_BACK' },
    { row: 20, message: 'Source activation tree is invalid.', injected: { applySourceManifest: before('Source activation tree is invalid.') }, expect: 'ROLLED_BACK' },
];

/** The identity checks that stay in BOTH directions, thrown by the rollback of an applied source. */
const ROLLBACK_SOURCE_ROWS: Row[] = [13, 19, 20].map((row) => {
    const message = { 13: 'Source activation gitlink index mismatch: vendor/module', 19: 'Source activation CAS mismatch: shipped.txt', 20: 'Source activation tree is invalid.' }[row]!;
    return { row, message: RUNTIME, injected: { verifyRuntimeIdentities: before(RUNTIME), rollbackSourceManifest: before(message) }, expect: 'DEGRADED', recoveryError: message };
});

/* ---- 1. crash -> boot: every stranded job settles against the real gate (C2) ---- */

async function crashedAndRecovered(stopAt: string, injected: Record<string, Handler> = {}) {
    const fx = fixture();
    await killedOwnerAt(fx, stopAt);
    const { createUpdateMaintenanceGate } = await import('../../services/update-maintenance-gate.js');
    await withInjections(injected, () => createUpdateMaintenanceGate({ projectPath: fx.root }).recoverOrDeclareManual({ waitMs: 2_000 }));
    return fx;
}

function settleOnly(fx: Fixture, jobId: string) {
    const settled = reconcileStrandedActivationJobs({ readGate: () => fx.gate.readPublicStatus() });
    return settled.find((entry: { jobId: string }) => entry.jobId === jobId);
}

test('boot settlement: a crash the gate rolled back leaves no job in activating', async () => {
    const fx = await crashedAndRecovered('SOURCE_APPLIED');
    const created = job(fx, 'activating');
    assert.equal(settleOnly(fx, created.id)?.code, 'source_update_activation_interrupted');
    assert.equal(jobState(created.id), 'failed');
});

test('boot settlement: a degraded reopen of the same transaction needs the human exit path', async () => {
    const fx = await crashedAndRecovered('SOURCE_APPLIED', { rollbackSourceManifest: before('Source activation CAS mismatch: shipped.txt') });
    assert.equal(fx.gate.readPublicStatus().degraded, 'source_tree_at_target');
    const created = job(fx, 'rollback_pending');
    assert.equal(settleOnly(fx, created.id)?.code, 'update_source_state_degraded');
    assert.equal(jobState(created.id), 'manual_recovery_required');
});

/** The command-board "Restart" row an earlier version put back to `pending` before it restarted. */
function restartRow(fx: Fixture, created: ReturnType<typeof job>) {
    const id = crypto.randomUUID();
    assert.equal(pendingServerActionsDb.insert({ id, actionType: 'safe-restart', expectedServerBuildId: fx.serverBuildId,
        sourceUpdateJobId: created.id, sourceUpdateTransactionId: created.transactionId,
        activationIdentitySha256: created.activationIdentitySha256, releaseCommit: fx.targetCommit }), 1);
    return id;
}

test('boot settlement: an automatic return closes its job and the leftover Restart row, and says so to the interface (ADR-283)', async () => {
    const fx = await crashedAndRecovered('CLAIMED');
    const created = job(fx, 'runtime_verifying');
    const actionHash = crypto.createHash('sha256').update(JSON.stringify(fx.action)).digest('hex');
    getConnection().prepare(`UPDATE source_update_jobs SET activation_identity_sha256 = ?, expected_server_build_id = ?,
        expected_client_build_id = ? WHERE id = ?`).run(actionHash, fx.serverBuildId, fx.clientBuildId, created.id);
    const row = restartRow(fx, { ...created, activationIdentitySha256: actionHash });
    const provenance = (directory: string) => JSON.parse(fs.readFileSync(path.join(fx.root, directory, 'BUILD_PROVENANCE.json'), 'utf8'));
    const settled = reconcileStrandedActivationJobs({
        projectRoot: fx.root, controlRoot: fx.gate.paths.controlRoot, readGate: () => fx.gate.readRecoveryEvidence(),
        runtime: { commit: provenance('dist-server').commit, serverBuildId: provenance('dist-server').buildId,
            clientBuildId: provenance('dist').buildId, version: '1.0.0.0' },
    }).find((entry: { jobId: string }) => entry.jobId === created.id);
    assert.deepEqual([settled?.state, settled?.rows], ['rolled_back', 1]);
    assert.equal(jobState(created.id), 'rolled_back');
    const closed = getConnection().prepare('SELECT status, error FROM pending_server_actions WHERE id = ?').get(row);
    assert.deepEqual(closed, { status: 'superseded', error: 'source_update_rollback_recovered' });
    assert.deepEqual(pendingServerActionsDb.listOpenForSourceUpdateJob(created.id), []);

    const shown = deriveUpdateJobAutomaticReturn(sourceUpdateJobsDb.getById(created.id)!, sourceUpdateJobsDb);
    assert.deepEqual({ ...shown, at: typeof shown?.at }, { failedVersion: VERSION, returnedToVersion: '1.0.0.0',
        reasonCode: 'release_did_not_start', at: 'string' });
    // The failed release stays on offer: a new job for the same version is accepted.
    assert.ok(job(fx, 'restart_queued', 'update-the-same-version-again').id);
});

// Changed on purpose (ADR-283): a crash at the handoff itself is now returned, so the
// MANUAL gate this settlement needs comes from a crash after the migrations began.
test('boot settlement: a MANUAL gate past the migrations mark makes its job manual, never leaves it pending', async () => {
    const fx = await crashedAndRecovered('MIGRATIONS_STARTED');
    assert.equal(fx.gate.readPublicStatus().state, 'MANUAL');
    const created = job(fx, 'activating');
    assert.equal(settleOnly(fx, created.id)?.code, 'source_update_manual_recovery_required');
    assert.equal(jobState(created.id), 'manual_recovery_required');
});

/* ---- 2. the in-process path: success pinned, then every row ---- */

test('an uninjected activation reaches the handoff with every effect real', async () => {
    const fx = fixture();
    const created = job(fx);
    const context = await activate(fx, created);
    assert.equal(context.handoff.descriptor.transactionId, fx.transactionId);
    assert.equal(readJournal(fx).phase, 'RESTARTING_HANDOFF');
    assert.equal(jobState(created.id), 'runtime_verifying');
    assert.equal(generationsAt(fx), 'target');
    assert.equal(sourceState(fx).atTarget, true);
    context.update.release();
});

test('B-1954: every pre-restart activation step is timed, in order, to the handoff', async () => {
    const fx = fixture();
    const created = job(fx);
    const steps: string[] = [];
    const timer = { step: (name: string, fn: () => unknown) => { steps.push(name); return fn(); } };
    const row = {
        sourceUpdateJobId: created.id, sourceUpdateTransactionId: created.transactionId,
        activationIdentitySha256: created.activationIdentitySha256, releaseCommit: fx.targetCommit,
    };
    const resolved = {
        action: {
            transactionId: fx.transactionId, originalHead: fx.originalHead, targetCommit: fx.targetCommit,
            version: VERSION, manifestSha256: fx.manifestSha256, candidateRoot: fx.candidateRoot, manifestPath: fx.manifestPath,
        },
        maintenance: fx.gate,
    };
    const context = await executeSourceUpdateActivation(row, resolved, { timer });
    assert.deepEqual(steps, [
        'prepare_source_activation', 'hash_candidate_trees', 'begin_update', 'recheck_activation_identity',
        'apply_source_manifest', 'capture_database_snapshot', 'hash_live_trees', 'exchange_generations',
        'hash_promoted_trees', 'verify_runtime_identities', 'prepare_bootstrap_handoff',
    ]);
    assert.equal(generationsAt(fx), 'target');
    context.update.release();
});

test('ADR-252 S5: the debounced idle mark (T0) rides on the activation receipt, outside the digests', async () => {
    const fx = fixture();
    const created = job(fx);
    const requestedAtMs = Date.now();
    const context = await activate(fx, created, { requestedAtMs, idleAtMs: requestedAtMs - 5 });
    const receipt = JSON.parse(fs.readFileSync(path.join(fx.candidateRoot, 'activation-receipt.json'), 'utf8'));
    assert.equal(receipt.stageTimings.idleAtMs, requestedAtMs - 5);
    assert.equal(JSON.stringify(receipt.runtimeIdentities ?? null).includes('idleAtMs'), false);
    assert.equal(receipt.schemaVersion, 1);
    context.update.release();
});

test('ADR-257 S0: the activator marks ride on the activation receipt, outside the digests; later ones are dropped', async () => {
    const fx = fixture();
    const created = job(fx);
    const requestedAtMs = Date.now();
    const context = await activate(fx, created, { requestedAtMs, idleAtMs: requestedAtMs - 5, activatorMarks: {
        activatorFirstTickAtMs: requestedAtMs - 900, idleWaitStartedAtMs: requestedAtMs - 800,
        idleWaitEndedAtMs: requestedAtMs + 1, gateClosedAtMs: requestedAtMs - 1, bogusAtMs: 1,
    } });
    const receipt = JSON.parse(fs.readFileSync(path.join(fx.candidateRoot, 'activation-receipt.json'), 'utf8'));
    assert.equal(receipt.stageTimings.activatorFirstTickAtMs, requestedAtMs - 900);
    assert.equal(receipt.stageTimings.idleWaitStartedAtMs, requestedAtMs - 800);
    assert.equal(Object.hasOwn(receipt.stageTimings, 'idleWaitEndedAtMs'), false, 'a mark after the request is dropped');
    assert.ok(receipt.stageTimings.gateClosedAtMs >= requestedAtMs, 'only activator marks are taken from the activator');
    assert.equal(Object.hasOwn(receipt.stageTimings, 'bogusAtMs'), false);
    assert.equal(JSON.stringify(receipt.runtimeIdentities ?? null).includes('activator'), false);
    context.update.release();
});

test('ADR-257 L1: the old process records its drain in a sidecar; the handed-off receipt is never rewritten', async () => {
    const fx = fixture();
    const created = job(fx);
    const context = await activate(fx, created, { requestedAtMs: Date.now() });
    const receiptFile = path.join(fx.candidateRoot, 'activation-receipt.json');
    const before = fs.readFileSync(receiptFile);
    assert.equal(recordHandoffDrainMark('drainStartedAtMs'), true);
    assert.equal(recordHandoffDrainMark('drainedSessions'), true);
    assert.equal(recordHandoffDrainMark('drainEndedAtMs'), true);
    assert.equal(recordHandoffDrainMark('gateOpenedAtMs'), false, 'only drain facts are accepted');
    assert.deepEqual(fs.readFileSync(receiptFile), before, 'the receipt bytes are unchanged after the handoff');
    const sidecar = JSON.parse(fs.readFileSync(path.join(fx.candidateRoot, 'activation-drain-marks.json'), 'utf8'));
    assert.equal(sidecar.stageTimings.drainedSessions, true);
    const marks = real.readActivationStageTimings(context.validation);
    assert.ok(marks.drainStartedAtMs >= marks.handoffAtMs);
    assert.ok(marks.drainEndedAtMs >= marks.drainStartedAtMs);
    assert.equal(marks.drainedSessions, true);
    assert.equal(Object.hasOwn(marks, 'gateOpenedAtMs'), false);
    context.update.release();
});

test('ADR-252 S0: the closed-gate stages leave wall-clock marks on the activation receipt', async () => {
    const fx = fixture();
    const created = job(fx);
    const requestedAtMs = Date.now();
    const context = await activate(fx, created, { requestedAtMs });
    const receiptFile = path.join(fx.candidateRoot, 'activation-receipt.json');
    const marks = JSON.parse(fs.readFileSync(receiptFile, 'utf8')).stageTimings;
    const order = ['activationRequestedAtMs', 'gateClosedAtMs', 'validatedAtMs', 'sourceAppliedAtMs',
        'dbSnapshotAtMs', 'exchangedVerifiedAtMs', 'handoffAtMs'];
    assert.equal(marks.activationRequestedAtMs, requestedAtMs);
    for (let index = 1; index < order.length; index += 1) {
        assert.ok(Number.isSafeInteger(marks[order[index]]), `${order[index]} recorded`);
        assert.ok(marks[order[index]] >= marks[order[index - 1]], `${order[index]} after ${order[index - 1]}`);
    }
    // The route marks the safe-restart spawn through the context it gets back.
    const receiptBytes = fs.readFileSync(receiptFile);
    context.markStage('restartTriggeredAtMs');
    assert.deepEqual(fs.readFileSync(receiptFile), receiptBytes, 'ADR-257 L1: a post-handoff mark goes to the sidecar');
    const after = real.readActivationStageTimings(context.validation);
    assert.ok(after.restartTriggeredAtMs >= marks.handoffAtMs);
    assert.equal(after.gateClosedAtMs, marks.gateClosedAtMs, 'a recorded mark is never rewritten');
    assert.equal(JSON.parse(fs.readFileSync(receiptFile, 'utf8')).schemaVersion, 1);
    context.update.release();
});

for (const entry of [...FORWARD_ROWS, ...ROLLBACK_SOURCE_ROWS.map((row) => ({ ...row, rollbackSite: true }))]) {
    const site = 'rollbackSite' in entry ? 'rollbackSourceManifest' : Object.keys(entry.injected).at(-1);
    test(`ب.2 row ${entry.row} in-process at ${site} ends ${entry.expect}`, async () => {
        const fx = fixture();
        const created = job(fx);
        const journalBefore = readJournal(fx);
        await withInjections(entry.injected, () => assert.rejects(activate(fx, created), (error: Error) => {
            assert.equal(error.message, entry.message);
            return true;
        }));
        const journal = assertSettled(fx, created.id);
        const status = fx.gate.readPublicStatus();
        if (entry.expect === 'REFUSED_PRE_GATE') {
            assert.deepEqual(journal, journalBefore, 'the gate never closed: not one journal write');
            assert.equal(jobState(created.id), 'failed');
            assert.equal(sourceState(fx).atOriginal, true);
            assert.notEqual(generationsAt(fx), 'target');
            return;
        }
        if (entry.expect === 'MANUAL') {
            assert.equal(journal.state, 'MANUAL');
            assert.equal(journal.recoveryError, entry.recoveryError);
            assert.equal(journal.reopenRefusedReason, 'update_reopen_generation_mismatch_client');
            assert.equal(generationsAt(fx), 'target', 'MANUAL only because the generations could not be restored');
            assert.equal(jobState(created.id), 'manual_recovery_required');
            return;
        }
        assert.equal(status.gateClosed, false);
        assert.notEqual(generationsAt(fx), 'target');
        if (entry.expect === 'DEGRADED') {
            assert.equal(status.degraded, 'source_tree_at_target');
            assert.equal(journal.recoveryError, entry.recoveryError);
            assert.equal(sourceState(fx).atTarget, true);
            assert.equal(jobState(created.id), 'manual_recovery_required');
            // Decision 7: the degraded reopen blocks the next activation before its gate closes.
            const next = job(fx, 'restart_queued', `${fx.transactionId}-next`);
            await assert.rejects(activate(fx, next), /update_source_state_degraded/);
            assert.equal(jobState(next.id), 'failed');
            return;
        }
        assert.equal(status.degraded, null);
        assert.equal(status.transactionId, null);
        assert.equal(sourceState(fx).atOriginal, true);
        assert.equal(jobState(created.id), 'rolled_back');
        if (entry.expect === 'REOPENED_PREVIOUS') {
            assert.equal(journal.recovery, 'REOPENED_PREVIOUS');
            assert.equal(journal.recoveryError, entry.recoveryError);
        } else {
            assert.equal(journal.rollbackReason, 'activation_failed');
        }
    });
}

/*
 * ADR-252 C1 (T-2193): the plan before the gate is an early refusal only. A
 * tracked file edited after it passed, and before the apply, is caught by the
 * full per-path CAS the apply runs inside the closed gate: refused before any
 * write, rolled back automatically, and the gate ends OPEN, never MANUAL.
 */
test('C1: a tracked file edited after the pre-gate plan is refused inside the gate before any write', async () => {
    const fx = fixture();
    const created = job(fx);
    const edited = path.join(fx.root, 'shipped.txt');
    const index = git(fx.root, 'ls-files', '-s', '-z');
    const injected: Record<string, Handler> = {
        planSourceManifest: (original, ...args) => {
            const plan = original(...args);
            fs.writeFileSync(edited, 'edited by a person after the plan\n');
            return plan;
        },
    };
    await withInjections(injected, () => assert.rejects(activate(fx, created), (error: Error) => {
        assert.equal(error.message, 'Source activation CAS mismatch: shipped.txt');
        return true;
    }));
    const journal = assertSettled(fx, created.id);
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, rollbackReason: journal.rollbackReason },
        { state: 'OPEN', gateClosed: false, rollbackReason: 'activation_failed' });
    assert.equal(fx.gate.readPublicStatus().degraded, null);
    assert.equal(jobState(created.id), 'rolled_back');
    assert.equal(fs.readFileSync(edited, 'utf8'), 'edited by a person after the plan\n', 'the edit is never overwritten');
    assert.equal(fs.existsSync(path.join(fx.root, 'added.txt')), false, 'no path was written');
    assert.equal(fs.existsSync(path.join(fx.root, 'removed.txt')), true, 'no path was removed');
    assert.equal(git(fx.root, 'ls-files', '-s', '-z'), index, 'the index is untouched');
    assert.equal(git(fx.root, 'rev-parse', 'HEAD'), fx.originalHead);
    assert.notEqual(generationsAt(fx), 'target');
});

/** Activate through the real gate; `afterClose` runs right after beginUpdate closed it. */
function activateClosing(fx: Fixture, created: ReturnType<typeof job>, afterClose: () => void) {
    const gate = { ...fx.gate, beginUpdate: async (...args: unknown[]) => {
        const update = await (fx.gate.beginUpdate as AnyFunction)(...args);
        afterClose();
        return update;
    } };
    const row = {
        sourceUpdateJobId: created.id, sourceUpdateTransactionId: created.transactionId,
        activationIdentitySha256: created.activationIdentitySha256, releaseCommit: fx.targetCommit,
    };
    const resolved = {
        action: {
            transactionId: fx.transactionId, originalHead: fx.originalHead, targetCommit: fx.targetCommit,
            version: VERSION, manifestSha256: fx.manifestSha256, candidateRoot: fx.candidateRoot, manifestPath: fx.manifestPath,
        },
        maintenance: gate,
    };
    return executeSourceUpdateActivation(row, resolved);
}

/** Assert an automatic rollback before any source write: gate OPEN, job rolled back, nothing moved. */
function assertRolledBackUnwritten(fx: Fixture, jobId: string) {
    const journal = assertSettled(fx, jobId);
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, rollbackReason: journal.rollbackReason,
        recovery: journal.recovery ?? null }, { state: 'OPEN', gateClosed: false, rollbackReason: 'activation_failed', recovery: null });
    assert.equal(fx.gate.readPublicStatus().degraded, null);
    assert.equal(jobState(jobId), 'rolled_back');
    assert.equal(fs.existsSync(path.join(fx.root, 'added.txt')), false, 'no path was written');
    assert.equal(fs.existsSync(path.join(fx.root, 'removed.txt')), true, 'no path was removed');
    assert.notEqual(generationsAt(fx), 'target');
}

test('C1 (S3): a tracked file edited after the in-gate identity re-check is refused by the in-gate CAS', async () => {
    const fx = fixture();
    const created = job(fx);
    const edited = path.join(fx.root, 'shipped.txt');
    await assert.rejects(activateClosing(fx, created, () => fs.writeFileSync(edited, 'edited inside the closed gate\n')),
        (error: Error) => { assert.equal(error.message, 'Source activation CAS mismatch: shipped.txt'); return true; });
    assertRolledBackUnwritten(fx, created.id);
    assert.equal(fs.readFileSync(edited, 'utf8'), 'edited inside the closed gate\n', 'the edit is never overwritten');
    assert.equal(git(fx.root, 'rev-parse', 'HEAD'), fx.originalHead);
});

/*
 * ADR-252 S3 (option B): the candidate checks and the early-refusal plan run
 * before beginUpdate; HEAD, the index, the manifest digest and the candidate
 * directory objects they read are pinned there and re-checked twice, once
 * just before the gate closes and once inside it.
 */
const TREE_CHANGES: Record<string, (fx: Fixture) => void> = {
    'HEAD moved': (fx) => git(fx.root, 'commit', '-q', '--allow-empty', '-m', 'a commit made after the plan'),
    'index changed': (fx) => git(fx.root, 'update-index', '--chmod=+x', '.gitignore'),
};

for (const [change, apply] of Object.entries(TREE_CHANGES)) {
    test(`S3: ${change} between the plan and the gate fails the job with the gate never closed`, async () => {
        const fx = fixture();
        const created = job(fx);
        const journalBefore = readJournal(fx);
        const injected: Record<string, Handler> = {
            planSourceManifest: (original, ...args) => { const plan = original(...args); apply(fx); return plan; },
        };
        await withInjections(injected, () => assert.rejects(activate(fx, created), /source_update_tree_changed/));
        assert.deepEqual(readJournal(fx), journalBefore, 'the gate never closed: not one journal write');
        assert.equal(jobState(created.id), 'failed');
        assert.equal(fs.existsSync(path.join(fx.root, 'added.txt')), false, 'no path was written');
        assert.notEqual(generationsAt(fx), 'target');
    });

    test(`S3: ${change} inside the closed gate is refused before any write; automatic rollback, gate OPEN`, async () => {
        const fx = fixture();
        const created = job(fx);
        await assert.rejects(activateClosing(fx, created, () => apply(fx)), /source_update_tree_changed/);
        assertRolledBackUnwritten(fx, created.id);
    });
}

test('S3: a candidate tree replaced after validation is refused inside the gate; automatic rollback, gate OPEN', async () => {
    const fx = fixture();
    const created = job(fx);
    const replace = () => {
        const tree = path.join(fx.candidateRoot, 'node_modules');
        fs.cpSync(tree, `${tree}.copy`, { recursive: true });
        fs.rmSync(tree, { recursive: true });
        fs.renameSync(`${tree}.copy`, tree);
    };
    await assert.rejects(activateClosing(fx, created, replace), /source_update_candidate_changed/);
    assertRolledBackUnwritten(fx, created.id);
});

test('S3: candidate validation runs before the gate closes; the gate only re-checks identities', async () => {
    const fx = fixture();
    const created = job(fx);
    const order: string[] = [];
    const gate = { ...fx.gate, beginUpdate: async (...args: unknown[]) => {
        order.push('beginUpdate');
        return (fx.gate.beginUpdate as AnyFunction)(...args);
    } };
    const injected: Record<string, Handler> = {
        validateCandidate: (original, ...args) => { order.push('validateCandidate'); return original(...args); },
        applySourceManifest: (original, ...args) => { order.push('applySourceManifest'); return original(...args); },
    };
    const row = {
        sourceUpdateJobId: created.id, sourceUpdateTransactionId: created.transactionId,
        activationIdentitySha256: created.activationIdentitySha256, releaseCommit: fx.targetCommit,
    };
    const resolved = {
        action: {
            transactionId: fx.transactionId, originalHead: fx.originalHead, targetCommit: fx.targetCommit,
            version: VERSION, manifestSha256: fx.manifestSha256, candidateRoot: fx.candidateRoot, manifestPath: fx.manifestPath,
        },
        maintenance: gate,
    };
    const context = await withInjections(injected, () => executeSourceUpdateActivation(row, resolved));
    assert.deepEqual(order, ['validateCandidate', 'beginUpdate', 'applySourceManifest']);
    assert.equal(readJournal(fx).phase, 'RESTARTING_HANDOFF');
    context.update.release();
});

test('ب.2 row 14 in-process: a partial exchange is undone from its durable receipt', async () => {
    const fx = fixture();
    const created = job(fx);
    const previousGenerations = generationsAt(fx);
    const partial: Handler = (original, validation, injected = {}) => {
        original(validation, { ...injected, names: ['nodeModules'] });
        const receipt = JSON.parse(fs.readFileSync(path.join(fx.candidateRoot, 'activation-receipt.json'), 'utf8'));
        assert.deepEqual(Object.keys(receipt.steps), ['nodeModules']);
        assert.equal(receipt.steps.nodeModules.state, 'exchanged');
        throw new Error('Activation atomic exchange failed: mv: partial');
    };
    await withInjections({ exchangeGenerations: partial },
        () => assert.rejects(activate(fx, created), /partial/));
    const receipt = JSON.parse(fs.readFileSync(path.join(fx.candidateRoot, 'activation-receipt.json'), 'utf8'));
    assert.deepEqual(Object.keys(receipt.steps).sort(), ['client', 'nodeModules', 'server']);
    for (const step of Object.values(receipt.steps) as { state: string }[]) assert.equal(step.state, 'rolled_back');
    assert.equal(receipt.state, 'rolled_back');
    assert.equal(generationsAt(fx), previousGenerations);
});

test('B-1448: an open terminal defers a real activation untouched; after it closes the next attempt hands off', async () => {
    const fx = fixture();
    const created = job(fx);
    const terminal = await fx.gate.acquireWriterLease({ kind: 'standalone-pty', waitMs: 100 });
    const journalBefore = readJournal(fx);
    const receiptsBefore = (sourceUpdateJobsDb.listReceipts(created.id) as unknown[]).length;
    // The production activation passes no wait; keep this test's activity wait short.
    const gate = { ...fx.gate, beginUpdate: (identity: unknown, options: object = {}) =>
        fx.gate.beginUpdate(identity, { ...options, activityWaitMs: 50 }) };
    const row = {
        sourceUpdateJobId: created.id, sourceUpdateTransactionId: created.transactionId,
        activationIdentitySha256: created.activationIdentitySha256, releaseCommit: fx.targetCommit,
    };
    const resolved = {
        action: {
            transactionId: fx.transactionId, originalHead: fx.originalHead, targetCommit: fx.targetCommit,
            version: VERSION, manifestSha256: fx.manifestSha256, candidateRoot: fx.candidateRoot, manifestPath: fx.manifestPath,
        },
        maintenance: gate,
    };
    await assert.rejects(executeSourceUpdateActivation(row, resolved), /update_lock_contended/);
    assert.equal(jobState(created.id), 'restart_queued');
    assert.deepEqual(readJournal(fx), journalBefore, 'the gate never closed: not one journal write');
    assert.equal((sourceUpdateJobsDb.listReceipts(created.id) as unknown[]).length, receiptsBefore);
    assert.equal(sourceState(fx).atOriginal, true, 'nothing was written');
    terminal.release();
    const context = await executeSourceUpdateActivation(row, resolved);
    assert.equal(readJournal(fx).phase, 'RESTARTING_HANDOFF');
    assert.equal(jobState(created.id), 'runtime_verifying');
    context.update.release();
});

test('B-2283: an activation takes the lock from a background build at once and hands off on its first attempt', async (t) => {
    const fx = fixture();
    const created = job(fx);
    // The background build holds the shared writer lease until it is told to yield.
    const build = await fx.gate.acquireWriterLease({ kind: 'source-update-prestage', waitMs: 100 });
    let yields = 0;
    setUpdateRouteHooks({ yieldPrestage: async () => { yields += 1; build.release(); return true; } });
    t.after(() => { setUpdateRouteHooks({}); build.release(); });
    const context = await activate(fx, created);
    assert.equal(yields, 1);
    assert.equal(readJournal(fx).phase, 'RESTARTING_HANDOFF');
    assert.equal(jobState(created.id), 'runtime_verifying');
    context.update.release();
});

test('B-2283: the gate does not close before the background build has yielded', async (t) => {
    const fx = fixture();
    const created = job(fx);
    let release = () => {};
    let begun = false;
    const yielded = new Promise<void>((resolve) => { release = resolve; });
    setUpdateRouteHooks({ yieldPrestage: () => yielded });
    t.after(() => { setUpdateRouteHooks({}); release(); });
    const beginUpdate = fx.gate.beginUpdate as AnyFunction;
    const gate = { ...fx.gate, beginUpdate: (...args: unknown[]) => { begun = true; return beginUpdate(...args); } };
    const activation = activate({ ...fx, gate }, created);
    for (let waited = 0; waited < 2_000 && !begun; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    const begunBeforeYield = begun;
    release();
    (await activation).update.release();
    assert.deepEqual([begunBeforeYield, begun], [false, true]);
});

test('B-2283: a failing or absent prestage hook never fails the activation', async (t) => {
    t.after(() => setUpdateRouteHooks({}));
    const hooks: Array<Record<string, unknown>> = [
        {}, { yieldPrestage: () => { throw new Error('x'); } }, { yieldPrestage: async () => { throw new Error('x'); } }];
    for (const hook of hooks) {
        setUpdateRouteHooks(hook);
        const fx = fixture();
        const context = await activate(fx, job(fx));
        assert.equal(readJournal(fx).phase, 'RESTARTING_HANDOFF');
        context.update.release();
    }
});

test('a real beginUpdate refusal fails the job and leaves the gate exactly as it was', async () => {
    const fx = fixture();
    const blocker = await fx.gate.beginUpdate({ ...fx.identity, transactionId: `${fx.transactionId}-other` }, { waitMs: 200 });
    blocker.release();
    const before = readJournal(fx);
    const created = job(fx);
    // The journal is UPDATING under another transaction whose owner is this living process.
    await assert.rejects(activate(fx, created), /update_maintenance_active/);
    assert.equal(jobState(created.id), 'failed');
    assert.equal(readJournal(fx).sequence, before.sequence);
    assert.equal(sourceState(fx).atOriginal, true, 'nothing was written');
});

/*
 * B-1126 (found by this test, T-1728). ب.2 row 18 in-process, with a REAL
 * obstacle: a stale handoff temporary makes the descriptor write fail (EEXIST)
 * after `prepareBootstrapHandoff` already moved the journal to
 * RESTARTING_HANDOFF. system.js recorded that phase only after the call
 * returned, so rollback() asked for ACTIVATION_QUEUED -> ROLLBACK_PREPARED, the
 * gate refused, and only the leases were released: UPDATING and closed under
 * this living process. The phase is now read back from the gate.
 */
test('ب.2 row 18 in-process — a failed handoff write does not leave a closed gate with a live owner', async () => {
    const fx = fixture();
    const created = job(fx);
    fs.writeFileSync(path.join(fx.gate.paths.controlRoot, `.bootstrap-handoff.${process.pid}.tmp`), '');
    await assert.rejects(activate(fx, created), /EEXIST/);
    const journal = readJournal(fx);
    assert.equal(jobState(created.id), 'manual_recovery_required');
    assert.ok(!(journal.gateClosed && journal.owner),
        `closed gate names this live process: state=${journal.state} phase=${journal.phase} pid=${journal.owner?.pid}`);
});

/*
 * B-1127 (found by this test, T-1728). ب.2 row 21 in-process: after the
 * handoff, `rollback()` used to leave the job in rollback_pending, and
 * `declareManual` kept `owner` — this living process — so `doctor
 * --reopen-gate` refused with update_owner_alive until the process died.
 * MANUAL now names no owner and the job ends manual_recovery_required.
 */
test('ب.2 row 21 in-process — a post-handoff rollback ends MANUAL without an owner and a terminal job', async () => {
    const fx = fixture();
    const created = job(fx);
    const context = await activate(fx, created);
    assert.throws(() => context.rollback('restart_failed'), /update_database_state_unknown/);
    const journal = readJournal(fx);
    assert.equal(journal.state, 'MANUAL');
    assert.equal(journal.recoveryError, 'update_database_state_unknown');
    assert.equal(journal.owner, null, `MANUAL still names this live process as owner (pid ${journal.owner?.pid})`);
    assert.ok(TERMINAL_JOB.has(jobState(created.id)), `job left in ${jobState(created.id)}`);
    // Added with ADR-283: MANUAL holds for this process's life, but the target never ran, so
    // the next process start returns the previous release (B-2197 refusals end here).
    const next = await fx.gate.recoverOrDeclareManual({ waitMs: 2_000 });
    assert.deepEqual(next, { state: 'OPEN', recovered: true, phase: 'ROLLED_BACK' });
    assert.notEqual(generationsAt(fx), 'target');
    assert.equal(sourceState(fx).atOriginal, true);
});

/* ---- 3. the H1 chain: a real apply failure, then a real rollback failure — no injection ---- */

test('H1 chain: index.lock fails the apply after its worktree writes and the rollback after its own; the gate reopens', async () => {
    const fx = fixture();
    const created = job(fx);
    const lock = path.join(fx.root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    await assert.rejects(activate(fx, created), /Source activation Git operation failed/);
    const journal = assertSettled(fx, created.id);
    // Reaching REOPENED_PREVIOUS at all proves the rollback threw: only then is reopenOrDeclareManual taken.
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, recovery: journal.recovery, owner: journal.owner },
        { state: 'OPEN', gateClosed: false, recovery: 'REOPENED_PREVIOUS', owner: null });
    assert.equal(journal.recoveryError, 'Source activation Git operation failed.');
    assert.equal(sourceState(fx).atOriginal, true, 'the rollback restored every worktree path before its index write failed');
    assert.equal(jobState(created.id), 'rolled_back');
    assert.equal(fs.existsSync(lock), true);
    const writer = await fx.gate.acquireWriterLease({ kind: 'git-write', waitMs: 200 });
    writer.release();
});

test('H1 chain: EACCES stops the apply half way, EEXIST stops the rollback half way; MANUAL with no owner, then a human exit', async () => {
    const fx = fixture({
        original: { '.gitignore': 'dist/\ndist-server/\nnode_modules/\n', 'a.txt': 'a-original\n', 'removed.txt': 'removed\n', 'ro/inner.txt': 'inner-original\n' },
        target: { 'a.txt': 'a-target\n', 'removed.txt': null, 'ro/inner.txt': 'inner-target\n' },
    });
    const created = job(fx);
    // Apply: unlinks removed.txt, installs a.txt, then cannot create its temporary inside ro/.
    fs.chmodSync(path.join(fx.root, 'ro'), 0o555);
    // Rollback: restores a.txt, then cannot create removed.txt's temporary (a stale one holds the name).
    const stale = path.join(fx.root, `removed.txt.nassaj-update-${process.pid}`);
    fs.writeFileSync(stale, 'stale');
    await assert.rejects(activate(fx, created), /EACCES/);
    const journal = assertSettled(fx, created.id);
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, owner: journal.owner, refused: journal.reopenRefusedReason },
        { state: 'MANUAL', gateClosed: true, owner: null, refused: 'update_reopen_source_tree_mixed' });
    assert.match(journal.recoveryError, /EEXIST/, 'the rollback failed for real, on its own obstacle');
    assert.equal(fs.readFileSync(path.join(fx.root, 'a.txt'), 'utf8'), 'a-original\n');
    assert.equal(fs.existsSync(path.join(fx.root, 'removed.txt')), false);
    assert.equal(jobState(created.id), 'manual_recovery_required');

    // MANUAL is not a dead end: the operator clears both obstacles, restores the one path, and reopens.
    fs.rmSync(stale);
    fs.chmodSync(path.join(fx.root, 'ro'), 0o755);
    git(fx.root, 'checkout', '--', 'removed.txt');
    const reopened = await fx.gate.reopenOnPreviousGeneration({ waitMs: 2_000, dryRun: false });
    assert.equal(reopened.applied, true);
    const status = fx.gate.readPublicStatus();
    assert.deepEqual({ gateClosed: status.gateClosed, degraded: status.degraded, human: status.metrics.interventionsRequired },
        { gateClosed: false, degraded: null, human: 1 });
});
