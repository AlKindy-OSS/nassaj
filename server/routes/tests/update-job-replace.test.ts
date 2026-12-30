/**
 * ADR-253 (T-2195) — replace a stale pending update job with the latest release.
 *
 * The REAL replacement route branch (routes/update-job-replace.js) and replacer
 * over the REAL repositories on a temporary database, with the SAME create path
 * as POST /api/system/update/jobs (createOrReuse / createDeferred). Only host
 * probes (gate journal, HEAD, runtime, live restart/worker) and the release
 * discovery are injected.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

import express from 'express';

const sandbox = fs.mkdtempSync(path.join(process.env.TMPDIR!, 'update-replace-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = path.join(sandbox, 'db.sqlite');
process.env.JWT_SECRET ||= 'update-replace-test-secret-0123456789abcdef0123';

const { closeConnection, getConnection } = await import('@/modules/database/connection.js');
const { initializeDatabase } = await import('@/modules/database/init-db.js');
const { pendingServerActionsDb, auditLogDb } = await import('@/modules/database/index.js');
const {
    sourceUpdateJobsDb, hashSourceUpdateIdempotencyKey, sourceUpdateRequestFingerprint,
} = await import('@/modules/database/repositories/source-update-jobs.db.js');
const { createUpdateJobAbandoner, settleSourceUpdateJobRows } = await import('../../services/update-job-abandon.js');
const {
    createUpdateJobReplacer, createLatestReleaseMemo, UPDATE_SUPERSEDED_BY_NEWER_RELEASE,
} = await import('../../services/update-job-replace.js');
const { replaceUpdateJob, replaceFields } = await import('../update-job-replace.js');
const { toActiveUpdateJobPayload } = await import('../update-job-abandon.js');
const { deriveUpdateJobTimeline } = await import('../../services/update-job-snapshot.js');
const { compareNassajReleaseVersions } = await import('../../../shared/release-version-policy.js');
const { buildSourceUpdateAction } = await import('../../../scripts/lib/source-update-action-schema.mjs');
await initializeDatabase();

const OLD = '2.3.3.15';
const LATEST = '2.3.3.17';
const ORIGINAL = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);
const PREVIOUS = 'c'.repeat(40);
const BUILD = 'd'.repeat(64);
const controlRoot = path.join(sandbox, 'control');
fs.mkdirSync(path.join(controlRoot, 'candidates'), { recursive: true });
const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const insertUser = (name: string) => Number(getConnection().prepare(
    'INSERT INTO users(username, password_hash, role) VALUES (?, ?, ?)',
).run(name, 'not-a-secret', 'owner').lastInsertRowid);
const ownerId = insertUser('adr253-owner');
const otherOwnerId = insertUser('adr253-other');

const OPEN_GATE = { state: 'OPEN', phase: 'ACTIVE_VERIFIED', gateClosed: false, degraded: null,
    oidAdmissionIntentPending: false, transactionId: 'update-previous-transaction-0001' };
type Probes = { gate: () => unknown; restartInFlight: boolean; leaseAlive: boolean; latest: string | null | Error };
let probes: Probes;
let createFault: Error | null = null;
let terminalCalls: Array<Record<string, unknown>> = [];
beforeEach(() => {
    probes = { gate: () => OPEN_GATE, restartInFlight: false, leaseAlive: false, latest: LATEST };
    createFault = null;
    terminalCalls = [];
    getConnection().prepare("UPDATE source_update_jobs SET state = 'failed' WHERE state NOT IN ('failed','activated','rolled_back','superseded','manual_recovery_required','cancelled')").run();
    // One pending safe-restart at a time (the dedup index): settle what a test left.
    getConnection().prepare("UPDATE pending_server_actions SET status = 'superseded' WHERE status = 'pending'").run();
    getConnection().prepare('UPDATE source_update_control SET active_job_id = NULL, worker_id = NULL, pid = NULL, start_ticks = NULL, boot_id = NULL, pgid = NULL, lease_expires_at = NULL WHERE singleton = 1').run();
});

const transact = (fn: () => unknown) => getConnection().transaction(fn)();
const abandoner = createUpdateJobAbandoner({
    jobs: sourceUpdateJobsDb, actions: pendingServerActionsDb, audit: auditLogDb, transact,
    readGate: () => probes.gate(), controlRoot: () => controlRoot,
    isRestartInFlight: () => probes.restartInFlight, isSafeRestartRunning: () => false,
    isLeaseOwnerAlive: () => probes.leaseAlive, readHead: () => ORIGINAL, runtimeCommit: () => PREVIOUS,
});
function makeReplacer(jobs: typeof sourceUpdateJobsDb = sourceUpdateJobsDb) {
    return createUpdateJobReplacer({
        jobs, actions: pendingServerActionsDb, audit: auditLogDb, transact, abandoner,
        settleRows: settleSourceUpdateJobRows, compareVersions: compareNassajReleaseVersions,
        afterTerminal: (context: Record<string, unknown>) => { terminalCalls.push(context); },
    });
}
let replacer = makeReplacer();

/** The create path of POST /api/system/update/jobs (index.js createJob), with an injectable fault. */
const createJob = (deferUntilIdle: boolean) => (input: Record<string, unknown>) => {
    if (createFault) throw createFault;
    if (!deferUntilIdle) return sourceUpdateJobsDb.createOrReuse(input as never);
    return sourceUpdateJobsDb.createDeferred({ ...(input as never), deferralDeadlineAt: Date.now() + 3_600_000 }, 'accepted');
};

type JobOptions = { state?: string; row?: 'executing' | 'pending' | 'none'; owner?: number; version?: string };
/** A job at `state` with its updater-exact action on disk and its bound safe-restart row. */
function job({ state = 'restart_queued', row = 'pending', owner = ownerId, version = OLD }: JobOptions = {}) {
    const id = crypto.randomUUID();
    const transactionId = `update-adr253-${id}`;
    const candidateRoot = path.join(controlRoot, 'candidates', transactionId);
    fs.mkdirSync(candidateRoot, { recursive: true });
    const built = buildSourceUpdateAction({ transactionId, originalHead: ORIGINAL, targetCommit: TARGET, version,
        manifestPath: path.join(candidateRoot, 'candidate-manifest.json'), manifestSha256: 'e'.repeat(64),
        expectedServerBuildId: BUILD, previousRuntimeOid: PREVIOUS });
    const bytes = `${JSON.stringify(built)}\n`;
    fs.writeFileSync(path.join(candidateRoot, 'activation-action.json'), bytes, { mode: 0o600 });
    const identity = sha(bytes.trim());
    const created = sourceUpdateJobsDb.createOrReuse({ id, ownerId: owner, expectedVersion: version, strategy: 'git-checkout-v2',
        autoActivate: true, idempotencyKeyHash: hashSourceUpdateIdempotencyKey(id),
        requestFingerprint: sourceUpdateRequestFingerprint(owner, version, 'git-checkout-v2', true) });
    assert.equal(created.reused, false);
    getConnection().prepare(`UPDATE source_update_jobs SET state = ?, transaction_id = ?, activation_identity_sha256 = ?,
        release_commit = ?, expected_server_build_id = ?, worker_fence = 3 WHERE id = ?`).run(state, transactionId, identity, TARGET, BUILD, id);
    getConnection().prepare('UPDATE source_update_control SET active_job_id = ? WHERE singleton = 1').run(id);
    let rowId: string | null = null;
    if (row !== 'none') {
        rowId = crypto.randomUUID();
        assert.equal(pendingServerActionsDb.insert({ id: rowId, actionType: 'safe-restart', expectedServerBuildId: BUILD,
            sourceUpdateJobId: id, sourceUpdateTransactionId: transactionId, activationIdentitySha256: identity, releaseCommit: TARGET }), 1);
        if (row === 'executing') assert.equal(pendingServerActionsDb.claimForExecution(rowId), 1);
    }
    return { id, rowId };
}

/** An owner job parked on session idle: no worker, worker_fence NULL. */
function awaitingJob() {
    const id = crypto.randomUUID();
    const created = sourceUpdateJobsDb.createDeferred({ id, ownerId, expectedVersion: OLD, strategy: 'git-checkout-v2', autoActivate: true,
        idempotencyKeyHash: hashSourceUpdateIdempotencyKey(id), deferralDeadlineAt: Date.now() + 3_600_000,
        requestFingerprint: sourceUpdateRequestFingerprint(ownerId, OLD, 'git-checkout-v2', true, true) }, 'awaiting_sessions');
    assert.equal(created.job?.worker_fence, null);
    return { id };
}

const audits = (action: string) => (auditLogDb.recent(1000) as Array<{ action: string; metadata: string | null }>)
    .filter((entry) => entry.action === action);
const snapshot = (id: string) => {
    const row = sourceUpdateJobsDb.getById(id)!;
    return { state: row.state, seq: row.progress_seq, code: row.error_code, receipts: (sourceUpdateJobsDb.listReceipts(id) as unknown[]).length };
};

const app = express();
app.use(express.json());
app.post('/api/system/update/jobs', async (req, res) => {
    const user = { id: Number(req.get('x-test-owner') || ownerId) };
    try {
        const result = await replaceUpdateJob({
            ownerId: user.id, replaceJobId: req.body.replaceJobId, expectedVersion: req.body.expectedVersion,
            strategy: 'git-checkout-v2', deferUntilIdle: req.body.deferUntilIdle === true, consentVersion: req.body?.consent?.version,
            idempotencyKeyHash: hashSourceUpdateIdempotencyKey(req.get('Idempotency-Key')!), create: createJob(req.body.deferUntilIdle === true),
        }, {
            replacer, fingerprint: sourceUpdateRequestFingerprint, newId: () => crypto.randomUUID(),
            discoverLatest: async () => {
                if (probes.latest instanceof Error) throw probes.latest;
                return { release: { version: probes.latest } };
            },
        });
        res.status(result.status).json(result.body);
    } catch (error) {
        res.status((error as { status?: number }).status || 500).json({ success: false, code: (error as { code?: string }).code || 'update_failed' });
    }
});
const server = app.listen(0);
await new Promise<void>((resolve) => server.once('listening', () => resolve()));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(() => { server.close(); closeConnection(); fs.rmSync(sandbox, { recursive: true, force: true }); });

async function replace(replaceJobId: string, overrides: Record<string, unknown> = {}, { key = crypto.randomUUID(), owner = ownerId } = {}) {
    const body = { expectedVersion: LATEST, replaceJobId, activateWhenIdle: true, consent: { version: LATEST }, ...overrides };
    const response = await fetch(`${base}/api/system/update/jobs`, {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'Idempotency-Key': key, 'x-test-owner': String(owner) },
    });
    return { status: response.status, body: await response.json() as any, key };
}

test('ACCEPTANCE: a 2.3.3.15 job stuck in restart_queued is replaced by 2.3.3.17 in one click; 15 never activates', async () => {
    const stale = job();
    const before = snapshot(stale.id);
    const superseded = audits('update_job_superseded').length;
    const consents = audits('update_consent_recorded').length;
    assert.deepEqual(replacer.evaluate(sourceUpdateJobsDb.getById(stale.id), LATEST), { ok: true, latestVersion: LATEST });

    const response = await replace(stale.id);
    assert.equal(response.status, 202);
    assert.equal(response.body.reused, false);
    assert.equal(response.body.replacedJobId, stale.id);
    const fresh = sourceUpdateJobsDb.getById(response.body.jobId)!;
    // The new job is a NEW job for 17 with the owner's consent; the old one is never retargeted.
    assert.deepEqual([fresh.expected_version, fresh.auto_activate, fresh.state], [LATEST, 1, 'accepted']);
    const old = sourceUpdateJobsDb.getById(stale.id)!;
    assert.deepEqual([old.state, old.error_code, old.expected_version], ['superseded', UPDATE_SUPERSEDED_BY_NEWER_RELEASE, OLD]);
    assert.ok(old.completed_at);
    assert.equal(snapshot(stale.id).receipts, before.receipts + 1, 'exactly one recovery receipt');
    const receipt = (sourceUpdateJobsDb.listReceipts(stale.id) as Array<{ kind: string; facts_json: string }>).at(-1)!;
    assert.equal(receipt.kind, 'recovery');
    assert.deepEqual(JSON.parse(receipt.facts_json), { code: UPDATE_SUPERSEDED_BY_NEWER_RELEASE, supersededPhase: 'restart_queued',
        intervention: 'human', actorId: ownerId, fromVersion: OLD, toVersion: LATEST, supersededByJobId: fresh.id });
    // 15 can never activate: its restart row is settled and it is not auto-activatable.
    const row = pendingServerActionsDb.getById(stale.rowId!)!;
    assert.deepEqual([row.status, row.error], ['superseded', UPDATE_SUPERSEDED_BY_NEWER_RELEASE]);
    assert.equal(sourceUpdateJobsDb.listAutoActivatable().some((candidate: { id: string }) => candidate.id === stale.id), false);
    assert.equal((getConnection().prepare('SELECT active_job_id FROM source_update_control WHERE singleton = 1').get() as { active_job_id: string | null }).active_job_id, null);
    // Audit: superseded, then consent for 17 — once each, in that order.
    const newSuperseded = audits('update_job_superseded').slice(0, audits('update_job_superseded').length - superseded);
    const newConsents = audits('update_consent_recorded').slice(0, audits('update_consent_recorded').length - consents);
    assert.equal(newSuperseded.length, 1);
    assert.equal(newConsents.length, 1);
    assert.equal(JSON.parse(newConsents[0].metadata!).version, LATEST);
    assert.equal(JSON.parse(newConsents[0].metadata!).jobId, fresh.id);
    assert.equal(JSON.parse(newSuperseded[0].metadata!).newJobId, fresh.id);
    const ids = (auditLogDb.recent(5) as Array<{ id: number; action: string }>).filter((entry) => entry.action !== 'update_deferral_created');
    assert.deepEqual(ids.slice(0, 2).map((entry) => entry.action), ['update_consent_recorded', 'update_job_superseded']);
    // F6: parity with the worker's terminal path.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(terminalCalls.map((call) => [call.jobId, call.state]), [[stale.id, 'superseded']]);
    // The owner's active job is now the 17 job.
    assert.equal(sourceUpdateJobsDb.getActiveForOwner(ownerId)?.id, fresh.id);
});

test('idempotent replay returns the same new job and never supersedes twice', async () => {
    const stale = job();
    const first = await replace(stale.id);
    assert.equal(first.status, 202);
    const counts = [audits('update_job_superseded').length, audits('update_consent_recorded').length, snapshot(stale.id).receipts];
    const again = await replace(stale.id, {}, { key: first.key });
    assert.deepEqual([again.status, again.body.jobId, again.body.reused], [202, first.body.jobId, true]);
    assert.deepEqual([audits('update_job_superseded').length, audits('update_consent_recorded').length, snapshot(stale.id).receipts], counts);
    // The same key with a different request is a mismatch, not a second supersede.
    const mismatch = await replace(stale.id, { deferUntilIdle: true }, { key: first.key });
    assert.deepEqual([mismatch.status, mismatch.body.code], [409, 'idempotency_mismatch']);
    // A replay still works after discovery moved on (it runs before the latest check).
    probes.latest = '2.3.3.18';
    assert.equal((await replace(stale.id, {}, { key: first.key })).status, 202);
});

test('activator already claimed the restart row → 409 restart_claimed, nothing changes', async () => {
    const claimed = job({ row: 'executing' });
    const before = snapshot(claimed.id);
    assert.deepEqual(replaceFields(replacer.evaluate(sourceUpdateJobsDb.getById(claimed.id), LATEST)),
        { replaceable: { ok: false, reason: 'restart_claimed' }, latestVersion: LATEST });
    const response = await replace(claimed.id);
    assert.deepEqual([response.status, response.body.code, response.body.reason], [409, 'update_not_replaceable', 'restart_claimed']);
    assert.deepEqual(snapshot(claimed.id), before);
    assert.equal(pendingServerActionsDb.getById(claimed.rowId!)?.status, 'executing');
});

test('in-transaction recheck: a row claimed or a worker leased after the probe blocks the supersede', async () => {
    const races: [string, (id: string) => void, string][] = [
        ['activator claims the row', (id) => {
            const row = pendingServerActionsDb.listOpenForSourceUpdateJob(id)[0];
            assert.equal(pendingServerActionsDb.claimForExecution(row.id), 1);
        }, 'restart_claimed'],
        ['a worker takes the lease', () => {
            getConnection().prepare("UPDATE source_update_control SET worker_id = 'w', lease_expires_at = ? WHERE singleton = 1")
                .run(Date.now() + 60_000);
        }, 'in_flight_restart'],
    ];
    for (const [label, race, reason] of races) {
        const stale = job();
        const before = snapshot(stale.id);
        let lookups = 0;
        // The second idempotency lookup runs inside the transaction, after every probe.
        const racingJobs = Object.create(sourceUpdateJobsDb, { getByIdempotencyKey: { value: (owner: number, hash: string) => {
            lookups += 1;
            if (lookups === 2) race(stale.id);
            return sourceUpdateJobsDb.getByIdempotencyKey(owner, hash);
        } } });
        replacer = makeReplacer(racingJobs);
        try {
            const response = await replace(stale.id);
            assert.deepEqual([response.status, response.body.reason], [409, reason], label);
        } finally { replacer = makeReplacer(); }
        assert.equal(lookups, 2, label);
        assert.deepEqual(snapshot(stale.id), before, label);
        getConnection().prepare("UPDATE source_update_jobs SET state = 'failed' WHERE id = ?").run(stale.id);
        getConnection().prepare('UPDATE source_update_control SET worker_id = NULL, lease_expires_at = NULL WHERE singleton = 1').run();
    }
});

test('progress_seq changed between probe and write → blocked "changed", no write', async () => {
    const raced = job();
    const before = snapshot(raced.id);
    // A concurrent writer bumps progress_seq right after the probe read the row.
    const racingJobs = Object.create(sourceUpdateJobsDb, { getForOwner: { value: (id: string, owner: number) => {
        const row = sourceUpdateJobsDb.getForOwner(id, owner);
        getConnection().prepare('UPDATE source_update_jobs SET progress_seq = progress_seq + 1 WHERE id = ?').run(id);
        return row;
    } } });
    replacer = makeReplacer(racingJobs);
    try {
        const response = await replace(raced.id);
        assert.deepEqual([response.status, response.body.reason], [409, 'changed']);
    } finally { replacer = makeReplacer(); }
    const after = snapshot(raced.id);
    assert.deepEqual([after.state, after.seq, after.receipts], [before.state, Number(before.seq) + 1, before.receipts]);
    assert.equal(pendingServerActionsDb.getById(raced.rowId!)?.status, 'pending');
    assert.equal(terminalCalls.length, 0);
});

test('version not newer or not the latest → 409; discovery unavailable → 409', async () => {
    const stale = job();
    probes.latest = OLD;
    let response = await replace(stale.id, { expectedVersion: OLD, consent: { version: OLD } });
    assert.deepEqual([response.status, response.body.code], [409, 'update_target_not_newer']);
    assert.equal(replacer.evaluate(sourceUpdateJobsDb.getById(stale.id), OLD).reason, 'not_newer');
    probes.latest = '2.3.3.18';
    response = await replace(stale.id);
    assert.deepEqual([response.status, response.body.code, response.body.latestVersion], [409, 'update_target_not_latest', '2.3.3.18']);
    probes.latest = new Error('release_source_unavailable');
    response = await replace(stale.id);
    assert.deepEqual([response.status, response.body.code, response.body.reason], [409, 'update_target_not_latest', 'discovery_unavailable']);
    assert.equal(replacer.evaluate(sourceUpdateJobsDb.getById(stale.id), null).reason, 'latest_unknown');
    assert.equal(sourceUpdateJobsDb.getById(stale.id)?.state, 'restart_queued');
});

test('consent is mandatory and must name the new version', async () => {
    const stale = job();
    const missing = await replace(stale.id, { consent: undefined });
    assert.deepEqual([missing.status, missing.body.code], [400, 'update_consent_required']);
    const mismatch = await replace(stale.id, { consent: { version: OLD } });
    assert.deepEqual([mismatch.status, mismatch.body.code], [409, 'update_consent_mismatch']);
    const badId = await replace('not-a-uuid');
    assert.deepEqual([badId.status, badId.body.code], [400, 'invalid_replace_job_id']);
    assert.equal(sourceUpdateJobsDb.getById(stale.id)?.state, 'restart_queued');
});

test('another owner, or an id that is not the active job, is refused', async () => {
    const stale = job();
    const foreign = await replace(stale.id, {}, { owner: otherOwnerId });
    assert.deepEqual([foreign.status, foreign.body.code], [404, 'update_job_not_found']);
    const unknown = await replace(crypto.randomUUID());
    assert.deepEqual([unknown.status, unknown.body.code], [404, 'update_job_not_found']);
    // An old finished job of the same owner is not the active job.
    getConnection().prepare("UPDATE source_update_jobs SET state = 'failed' WHERE id = ?").run(stale.id);
    const active = job({ state: 'awaiting_sessions', row: 'none' });
    const notActive = await replace(stale.id);
    assert.deepEqual([notActive.status, notActive.body.code], [409, 'update_replace_target_not_active']);
    assert.equal(sourceUpdateJobsDb.getById(active.id)?.state, 'awaiting_sessions');
});

test('each non-replaceable state is refused with its reason', async () => {
    const cases: [string, string][] = [
        ['accepted', 'worker_running'], ['resolving', 'worker_running'], ['resolved', 'worker_running'],
        ['downloading', 'worker_running'], ['archive_verified', 'worker_running'], ['extracting', 'worker_running'],
        ['staging', 'worker_running'], ['candidate_sealed', 'worker_running'],
        ['activating', 'activation_started'], ['runtime_verifying', 'activation_started'], ['rollback_pending', 'activation_started'],
    ];
    for (const [state, reason] of cases) {
        const stuck = job({ state, row: 'none' });
        const before = snapshot(stuck.id);
        const response = await replace(stuck.id);
        assert.deepEqual([response.status, response.body.code, response.body.reason], [409, 'update_not_replaceable', reason], state);
        assert.deepEqual(snapshot(stuck.id), before, state);
        getConnection().prepare("UPDATE source_update_jobs SET state = 'failed' WHERE id = ?").run(stuck.id);
    }
    // restart_queued follows abandon's fail-closed probes exactly.
    const blocked: [string, () => void, string][] = [
        ['gate closed', () => { probes.gate = () => ({ ...OPEN_GATE, state: 'UPDATING', gateClosed: true }); }, 'gate_closed'],
        ['restart in flight', () => { probes.restartInFlight = true; }, 'in_flight_restart'],
        ['worker alive', () => {
            probes.leaseAlive = true;
            getConnection().prepare("UPDATE source_update_control SET worker_id = 'w', lease_expires_at = 0 WHERE singleton = 1").run();
        }, 'in_flight_restart'],
    ];
    for (const [label, arrange, reason] of blocked) {
        probes = { ...probes, gate: () => OPEN_GATE, restartInFlight: false, leaseAlive: false };
        const stuck = job();
        arrange();
        const response = await replace(stuck.id);
        assert.deepEqual([response.status, response.body.reason], [409, reason], label);
        assert.equal(sourceUpdateJobsDb.getById(stuck.id)?.state, 'restart_queued', label);
        getConnection().prepare("UPDATE source_update_jobs SET state = 'failed' WHERE id = ?").run(stuck.id);
        getConnection().prepare('UPDATE source_update_control SET worker_id = NULL WHERE singleton = 1').run();
        getConnection().prepare("UPDATE pending_server_actions SET status = 'superseded' WHERE status = 'pending'").run();
    }
});

test('F2: a create failure rolls the supersede back completely', async () => {
    const stale = job();
    const before = snapshot(stale.id);
    const counts = [audits('update_job_superseded').length, audits('update_consent_recorded').length];
    createFault = Object.assign(new Error('schema group unavailable'), { status: 503, code: 'schema_group_unavailable' });
    const response = await replace(stale.id);
    assert.deepEqual([response.status, response.body.code], [503, 'schema_group_unavailable']);
    assert.deepEqual(snapshot(stale.id), before, 'old job untouched: still restart_queued, same seq, no receipt');
    assert.equal(pendingServerActionsDb.getById(stale.rowId!)?.status, 'pending', 'restart row untouched');
    assert.equal((getConnection().prepare('SELECT active_job_id FROM source_update_control WHERE singleton = 1').get() as { active_job_id: string }).active_job_id, stale.id);
    assert.deepEqual([audits('update_job_superseded').length, audits('update_consent_recorded').length], counts);
    assert.equal(sourceUpdateJobsDb.getActiveForOwner(ownerId)?.id, stale.id);
    assert.equal(terminalCalls.length, 0);
    createFault = null;
    const retried = await replace(stale.id);
    assert.equal(retried.status, 202);
});

test('supersede from awaiting_sessions (worker_fence NULL) and the new job timeline starts at its own created_at', async () => {
    const parked = awaitingJob();
    const response = await replace(parked.id, { deferUntilIdle: true });
    assert.equal(response.status, 202);
    const old = sourceUpdateJobsDb.getById(parked.id)!;
    assert.deepEqual([old.state, old.error_code], ['superseded', UPDATE_SUPERSEDED_BY_NEWER_RELEASE]);
    const receipts = sourceUpdateJobsDb.listReceipts(parked.id) as Array<{ worker_fence: number; phase: string }>;
    assert.deepEqual(receipts.map((receipt) => [receipt.worker_fence, receipt.phase]), [[0, 'awaiting_sessions']]);
    const fresh = sourceUpdateJobsDb.getById(response.body.jobId)!;
    assert.equal(fresh.defer_until_idle, 1);
    const timeline = deriveUpdateJobTimeline(fresh, sourceUpdateJobsDb);
    assert.ok(timeline.stageTimeline && timeline.stageTimeline.length === 1, 'only the new job\'s own entry');
    assert.equal(timeline.stageTimeline[0].state, 'accepted');
    // created_at has second resolution; the first entry is in that same second or later.
    assert.ok(timeline.stageTimeline[0].enteredAtMs >= timeline.createdAtMs!, 'timeline starts at the new job\'s created_at');
    assert.ok(timeline.stageTimeline[0].enteredAtMs < timeline.createdAtMs! + 1000);
    assert.equal(timeline.stageTimeline.some((entry: { state: string }) => entry.state === 'awaiting_sessions'), false);
});

test('F4: settlement idempotency names the terminal state, so a repeat reads "already"', () => {
    const stale = job();
    const row = sourceUpdateJobsDb.getById(stale.id)!;
    const input = { jobId: stale.id, ownerId, expectedState: 'restart_queued' as const, expectedProgressSeq: Number(row.progress_seq),
        terminalState: 'superseded' as const, code: UPDATE_SUPERSEDED_BY_NEWER_RELEASE, message: 'm', facts: { code: 'x' } };
    assert.equal(sourceUpdateJobsDb.abandonByOwner(input).outcome, 'abandoned');
    assert.equal(sourceUpdateJobsDb.abandonByOwner(input).outcome, 'already');
    assert.equal(sourceUpdateJobsDb.abandonByOwner({ ...input, terminalState: 'failed' }).outcome, 'terminal');
    const settled = sourceUpdateJobsDb.getById(stale.id);
    assert.equal(abandoner.evaluate(settled, { terminalState: 'superseded', code: UPDATE_SUPERSEDED_BY_NEWER_RELEASE }).abandoned, true);
    assert.equal(abandoner.evaluate(settled).abandoned, false, 'the default (abandon) settlement is a different one');
    assert.throws(() => sourceUpdateJobsDb.abandonByOwner({ ...input, terminalState: 'activated' as never }), /terminal_state_invalid/);
});

test('active-job payload carries replaceable + latestVersion; the memo serves peek() without awaiting', async () => {
    const stale = job();
    const payload = toActiveUpdateJobPayload(sourceUpdateJobsDb.getById(stale.id), abandoner.evaluate(sourceUpdateJobsDb.getById(stale.id)),
        replacer.evaluate(sourceUpdateJobsDb.getById(stale.id), LATEST));
    assert.deepEqual([payload.replaceable, payload.latestVersion, payload.targetVersion], [{ ok: true }, LATEST, OLD]);
    assert.equal('replaceable' in toActiveUpdateJobPayload(sourceUpdateJobsDb.getById(stale.id), abandoner.evaluate(sourceUpdateJobsDb.getById(stale.id))), false);
    let calls = 0;
    const memo = createLatestReleaseMemo(async () => { calls += 1; return { release: { version: LATEST } }; });
    assert.equal(memo.peek(), null, 'unknown until the first discovery');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(memo.peek(), LATEST);
    assert.equal((await memo.discover!())?.release.version, LATEST);
    assert.equal(calls, 2);
    assert.deepEqual([createLatestReleaseMemo(null).discover, createLatestReleaseMemo(null).peek()], [null, null]);
});

test('B-1957: a failing or empty discovery is re-warmed by peek() at most once per retry gap', async () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    let clock = 1_000_000;
    let calls = 0;
    let outcome: 'reject' | 'empty' | 'ok' = 'reject';
    const memo = createLatestReleaseMemo(async () => {
        calls += 1;
        if (outcome === 'reject') throw new Error('discovery_unavailable');
        return outcome === 'empty' ? { release: { version: '' } } : { release: { version: LATEST } };
    }, { now: () => clock, retryGapMs: 60_000 });
    assert.equal(memo.peek(), null);
    assert.equal(memo.peek(), null, 'an in-flight attempt is not duplicated');
    await flush();
    for (let poll = 0; poll < 30; poll += 1) { clock += 1_000; assert.equal(memo.peek(), null); await flush(); }
    assert.equal(calls, 1, 'a ~1s dialog poll does not re-run a failed discovery inside the gap');
    clock += 30_000;
    outcome = 'empty';
    memo.peek();
    await flush();
    assert.equal(calls, 2, 'the gap elapsed, so the next poll re-warms');
    clock += 59_999;
    memo.peek();
    await flush();
    assert.equal(calls, 2, 'an empty result is treated like a failure');
    clock += 1;
    outcome = 'ok';
    memo.peek();
    await flush();
    assert.deepEqual([calls, memo.peek()], [3, LATEST]);
    await flush();
    assert.equal(calls, 3, 'a known version is served without discovery');
});

test('B-2283: over the real jobs table, a newer release is prepared beside the waiting job and the replacement adopts it', async (t) => {
    const { execFileSync } = await import('node:child_process');
    const { createActiveJobInspector } = await import('../../services/update-job-replace.js');
    const { createUpdatePrestager } = await import('../../services/update-prestager.js');
    const { createPrestageSlot } = await import('../../services/update-prestage-slot.js');
    const { buildPrestageIdentityKey } = await import('../../services/update-prestage-identity.js');
    const appRoot = path.join(sandbox, 'node-b2283');
    fs.mkdirSync(appRoot, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: appRoot });
    const waiting = job();
    const LATEST_COMMIT = '9'.repeat(40);
    const H = (c: string) => c.repeat(64);
    const identity = buildPrestageIdentityKey({
        releaseCommit: LATEST_COMMIT,
        sourcePin: { repositoryUrl: 'https://github.com/AlKindy-OSS/nassaj.git', remote: 'origin', branch: 'main', tag: `v${LATEST}` },
        runtime: { version: 'v24.0.0', modules: '137', napi: '10', platform: 'linux', arch: 'x64',
            binary: { realpath: '/usr/bin/node', dev: 1, ino: 2, size: 3, mtimeMs: 4 } },
        npm: { realpath: '/usr/bin/npm', version: '11.0.0' }, builderBuildId: H('e'),
        buildInputs: { candidateScriptSha256: H('1'), publicViteSha256: H('2'), buildEnvSha256: H('3'),
            packageLockBlob: 'f'.repeat(40), strategy: 'git-checkout-v2' },
    });
    const slot = createPrestageSlot({ appRoot, controlRoot, lockWaitMs: 2_000 });
    const prestager = createUpdatePrestager({
        appRoot, slot, env: {}, logger: { info() {} }, sleep: async () => {},
        buildPrestage: async ({ transactionId, beforeCandidate }: any) => {
            await beforeCandidate({ releaseCommit: LATEST_COMMIT, identity });
            fs.mkdirSync(path.join(controlRoot, 'candidates', transactionId), { recursive: true });
            const tree = (sha256: string) => ({ sha256, files: 1 });
            const manifest = { trees: { client: tree(H('1')), server: tree(H('2')), nodeModules: tree(H('3')) } };
            return { transactionId, manifest, manifestRaw: Buffer.from(JSON.stringify(manifest)) };
        },
        discoverRelease: async () => ({ release: { version: LATEST, tagName: `v${LATEST}`, commit: LATEST_COMMIT } }),
        readRuntime: () => ({ updateMode: 'release', isPlatform: false, hostReady: true, jobStrategy: 'git-checkout-v2',
            runtimeVersion: '2.3.3.14', runtimeCommit: PREVIOUS, builderBuildId: H('e') }),
        hasActiveJob: () => sourceUpdateJobsDb.listRuntimeReferences().length > 0,
        inspectActiveJobs: createActiveJobInspector({ jobs: sourceUpdateJobsDb, evaluate: replacer.evaluate }),
        listJobReferences: () => sourceUpdateJobsDb.listCandidateRetentionReferences(),
        lookupJob: () => null, readJournal: () => OPEN_GATE,
        sampleResources: async () => ({ cpuPercent: 5, memoryPercent: 5 }),
        readMemAvailable: () => 64 * 1024 ** 3, readFreeDisk: () => 64 * 1024 ** 3,
    } as never);
    t.after(() => prestager.stop());
    const cycle = async () => {
        await prestager.runCycle();
        for (let attempt = 0; attempt < 400 && prestager.buildInFlight(); attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return prestager.status();
    };
    // While the job is still working, activating or settling, nothing is prepared.
    for (const state of ['accepted', 'staging', 'candidate_sealed', 'activating', 'runtime_verifying', 'rollback_pending', 'manual_recovery_required']) {
        getConnection().prepare('UPDATE source_update_jobs SET state = ? WHERE id = ?').run(state, waiting.id);
        assert.deepEqual([(await cycle()).reasonCode, slot.read()], ['job_active', null], state);
    }
    getConnection().prepare("UPDATE source_update_jobs SET state = 'restart_queued' WHERE id = ?").run(waiting.id);
    assert.equal((await cycle()).state, 'ready');

    const transactionOf = (id: string) => sourceUpdateJobsDb.getById(id)!.transaction_id as string;
    assert.ok(fs.existsSync(path.join(controlRoot, 'candidates', transactionOf(waiting.id), 'activation-action.json')));
    const response = await replace(waiting.id);
    assert.equal(response.status, 202);
    const ready = slot.read();
    assert.deepEqual([ready.state, ready.target.version], ['ready', LATEST]);
    const adopted = await prestager.adoptionPort().slot.adopt(ready, { jobId: response.body.jobId, keyDigest: identity.digest });
    assert.equal(adopted.state, `adopted:${response.body.jobId}`);
});
