/**
 * ADR-257 S5 (D3, L4): the live-generation record on the REAL repository.
 *
 * Writing the record is an additive `activated`/`done` receipt. It must change
 * no job field and nothing derived from receipts: state, completed_at, the
 * dialog's stage timeline, the failure derivation and the update metrics are
 * compared before and after. The reader then finds it on the same database.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(process.env.TMPDIR!, 'live-generation-record-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = path.join(sandbox, 'db.sqlite');
process.env.JWT_SECRET ||= 'live-generation-record-test-secret-0123456789abcdef';

const { closeConnection, getConnection } = await import('@/modules/database/connection.js');
const { initializeDatabase } = await import('@/modules/database/init-db.js');
const { sourceUpdateJobsDb } = await import('@/modules/database/repositories/source-update-jobs.db.js');
const { deriveUpdateJobFailure, deriveUpdateJobTimeline } = await import('./update-job-snapshot.js');
const { durableReceiptFile, summarizeUpdateMetrics } = await import('./source-update-worker.js');
const { recordActivatedStageTimings } = await import('./update-activation-timing.js');
const { appendLiveGenerationRecord, readLiveGenerationRecord, LIVE_GENERATIONS_SCHEMA } = await import(
    '../../scripts/lib/live-generation-record.mjs');
await initializeDatabase();

after(() => {
    closeConnection();
    fs.rmSync(sandbox, { recursive: true, force: true });
});

const BOOT = 'b0b0b0b0-0000-4000-8000-000000000001';
const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const ownerId = Number(getConnection().prepare('INSERT INTO users(username, password_hash, role) VALUES (?, ?, ?)')
    .run('s5-owner', 'not-a-secret', 'owner').lastInsertRowid);

/** An activated job with its completion and metrics receipts, as a real activation leaves it. */
function activatedJob(id: string) {
    const identity = { jobId: id, transactionId: `update-tx-${id}`, activationIdentitySha256: sha(id) };
    sourceUpdateJobsDb.createOrReuse({ id, ownerId, expectedVersion: '2.3.3.20', idempotencyKeyHash: sha(`key-${id}`),
        requestFingerprint: sha(`fp-${id}`), strategy: 'git-checkout-v2' });
    getConnection().prepare(`UPDATE source_update_jobs SET state = 'runtime_verifying', transaction_id = ?,
        activation_identity_sha256 = ? WHERE id = ?`).run(identity.transactionId, identity.activationIdentitySha256, id);
    sourceUpdateJobsDb.appendActivationReceipt(identity, 'runtime_verifying', 'done',
        { runtimeIdentities: { nodeModules: { sha256: sha('nm'), files: 3 } } });
    assert.equal(sourceUpdateJobsDb.transitionActivation(identity, ['runtime_verifying'], 'activated'), true);
    recordActivatedStageTimings({ jobs: sourceUpdateJobsDb, identity, activationMarks: {},
        postBootMarks: { activatedAtMs: Date.now() }, gateStatus: null });
    return identity;
}

function derived(jobId: string) {
    const job = sourceUpdateJobsDb.getById(jobId) as Record<string, unknown>;
    const { serverNowMs: _ignored, ...timeline } = deriveUpdateJobTimeline(job, sourceUpdateJobsDb, 0);
    return {
        row: getConnection().prepare(`SELECT state, completed_at, updated_at, progress_seq, error_code
            FROM source_update_jobs WHERE id = ?`).get(jobId),
        timeline,
        failure: deriveUpdateJobFailure(job, sourceUpdateJobsDb),
        metrics: summarizeUpdateMetrics({ receipts: sourceUpdateJobsDb.listReceipts(jobId), state: 'activated' }),
    };
}

function record(transactionId: string) {
    return {
        schema: LIVE_GENERATIONS_SCHEMA, bootId: BOOT,
        nodeModules: {
            carried: false, carriedCount: 0, originTransactionId: transactionId, originAtMs: Date.now(),
            sha256: sha('nm'), files: 3, dev: '2049', ino: '77',
            fingerprint: { schema: 'nassaj-tree-stat/v1', sha256: sha('stat'), entries: 4 }, dependencyKey: null,
        },
    };
}

test('ADR-257 S5 (L4): writing the record leaves job state, completed_at, timeline, failure and metrics unchanged', () => {
    const identity = activatedJob('job-s5-a');
    const before = derived(identity.jobId);
    const receiptRoot = path.join(sandbox, 'receipts');
    const written = record(identity.transactionId);
    appendLiveGenerationRecord({ jobs: sourceUpdateJobsDb, identity, record: written,
        mirror: (entry: Record<string, unknown>) => durableReceiptFile(receiptRoot, { schemaVersion: 2, jobId: identity.jobId, ...entry }) });
    assert.deepEqual(derived(identity.jobId), before);
    const mirrored = fs.readdirSync(receiptRoot);
    assert.equal(mirrored.length, 1, 'mirrored to the receipt directory');
    assert.deepEqual(JSON.parse(JSON.parse(fs.readFileSync(path.join(receiptRoot, mirrored[0]), 'utf8')).factsJson),
        { liveGenerations: written });
    assert.deepEqual(readLiveGenerationRecord({ jobs: sourceUpdateJobsDb, bootId: BOOT }), { jobId: identity.jobId, record: written });
});

test('ADR-257 S5 (D3): on the real repository a newer activated job without a record hides the older record', () => {
    activatedJob('job-s5-b');
    assert.equal(readLiveGenerationRecord({ jobs: sourceUpdateJobsDb, bootId: BOOT }), null);
});
