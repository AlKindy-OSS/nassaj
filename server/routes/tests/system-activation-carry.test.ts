/**
 * ADR-257 §1 (S8): carry `node_modules` on the REAL in-process activation
 * path (`executeSourceUpdateActivation`), with the record read from the real
 * jobs table. The tree-identity module is wrapped only to COUNT full hashes
 * per directory; every digest, stat walk, rename and gate write is real.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
    VERSION, createActivationFixture, diskTempRoot, readJournal, sourceState,
} from '../../services/tests/source-activation-fixture.js';

type Fixture = ReturnType<typeof createActivationFixture>;
type AnyFunction = (...args: any[]) => any;
type Handler = (original: AnyFunction, ...args: any[]) => any;

const tmpDir = fs.mkdtempSync(path.join(diskTempRoot(), 'system-activation-carry-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'db.sqlite');
process.env.JWT_SECRET ||= 'test-secret-for-system-activation-carry-0123456789';

const hashCounts = new Map<string, number>();
const countHash = (directory: string) => {
    const key = fs.realpathSync(directory);
    hashCounts.set(key, (hashCounts.get(key) || 0) + 1);
};
const identityUrl = new URL('../../../scripts/lib/source-update-tree-identity.mjs', import.meta.url).href;
const realIdentity: Record<string, AnyFunction> = await import(identityUrl);
(mock as any).module(identityUrl, {
    exports: {
        ...realIdentity,
        hashTree: (directory: string, options?: object) => { countHash(directory); return realIdentity.hashTree(directory, options); },
        hashTreesInParallel: (directories: Record<string, string>, options: object = {}) => {
            for (const directory of Object.values(directories)) countHash(directory);
            return realIdentity.hashTreesInParallel(directories, options);
        },
    },
});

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
const { appendLiveGenerationRecord, LIVE_GENERATIONS_SCHEMA } = await import('../../../scripts/lib/live-generation-record.mjs');
const { executeSourceUpdateActivation } = await import('../system.js');
await initializeDatabase();

const fixtures: Fixture[] = [];
after(() => {
    for (const fixture of fixtures) fixture.cleanup();
    closeConnection();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

const KEY = { schema: 'nassaj-dependency-key/v1', sha256: '7'.repeat(64) };
const BOOT = realIdentity.readBootId();
const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const ownerId = Number(getConnection().prepare(
    `INSERT INTO users(username, password_hash, role) VALUES ('s8-owner', 'not-a-secret', 'owner')`,
).run().lastInsertRowid);

function createJob(id: string, transactionId: string, releaseCommit: string, state: string) {
    // One live job per request fingerprint: settle the previous test's job so this one is new, not reused.
    getConnection().prepare(`UPDATE source_update_jobs SET state = 'failed'
        WHERE state NOT IN ('failed', 'rolled_back', 'manual_recovery_required', 'activated')`).run();
    const strategy = 'git-checkout-v2' as const;
    sourceUpdateJobsDb.createOrReuse({ id, ownerId, expectedVersion: VERSION, strategy,
        idempotencyKeyHash: hashSourceUpdateIdempotencyKey(id), requestFingerprint: sourceUpdateRequestFingerprint(ownerId, VERSION, strategy) });
    const identity = { jobId: id, transactionId, activationIdentitySha256: sha(id) };
    getConnection().prepare(`UPDATE source_update_jobs SET state = ?, transaction_id = ?, activation_identity_sha256 = ?,
        release_commit = ? WHERE id = ?`).run(state, transactionId, identity.activationIdentitySha256, releaseCommit, id);
    return identity;
}

/** The job that installed the live node_modules: activated, with its live-generation record of this boot. */
async function originJob(fx: Fixture, { key = KEY, record = true }: { key?: object | null, record?: boolean } = {}) {
    const id = crypto.randomUUID();
    const identity = createJob(id, `update-origin-${id.slice(0, 8)}`, fx.originalHead, 'runtime_verifying');
    sourceUpdateJobsDb.appendActivationReceipt(identity, 'runtime_verifying', 'done', { runtimeIdentities: {} });
    assert.equal(sourceUpdateJobsDb.transitionActivation(identity, ['runtime_verifying'], 'activated'), true);
    if (!record) return identity;
    const live = path.join(fx.root, 'node_modules');
    await sleep(25); // the fixture's own writes are older than the coarse file clock tick
    const content = realIdentity.hashTree(live);
    const fingerprint = realIdentity.statTree(live);
    const directory = fs.lstatSync(live, { bigint: true });
    appendLiveGenerationRecord({ jobs: sourceUpdateJobsDb, identity, record: { schema: LIVE_GENERATIONS_SCHEMA, bootId: BOOT,
        nodeModules: { carried: false, carriedCount: 0, originTransactionId: identity.transactionId, originAtMs: Date.now(),
            sha256: content.sha256, files: content.files, dev: String(directory.dev), ino: String(directory.ino),
            fingerprint: { schema: fingerprint.schema, sha256: fingerprint.sha256, entries: fingerprint.entries },
            dependencyKey: key } } });
    return identity;
}

function fixture(dependencyKey: object | undefined = KEY) {
    const created = createActivationFixture({ dependencyKey });
    fixtures.push(created);
    return created;
}

function activate(fx: Fixture) {
    const created = createJob(crypto.randomUUID(), fx.transactionId, fx.targetCommit, 'restart_queued');
    const row = { sourceUpdateJobId: created.jobId, sourceUpdateTransactionId: created.transactionId,
        activationIdentitySha256: created.activationIdentitySha256, releaseCommit: fx.targetCommit };
    const resolved = {
        action: { transactionId: fx.transactionId, originalHead: fx.originalHead, targetCommit: fx.targetCommit, version: VERSION,
            manifestSha256: fx.manifestSha256, candidateRoot: fx.candidateRoot, manifestPath: fx.manifestPath },
        maintenance: fx.gate,
    };
    return { job: created, run: () => executeSourceUpdateActivation(row, resolved) };
}

async function withInjections<T>(injected: Record<string, Handler>, body: () => Promise<T>): Promise<T> {
    for (const [name, handler] of Object.entries(injected)) handlers.set(name, handler);
    try { return await body(); } finally { handlers.clear(); }
}

const nodeModulesCounts = (fx: Fixture) => ({
    live: hashCounts.get(fs.realpathSync(path.join(fx.root, 'node_modules'))) || 0,
    candidate: hashCounts.get(fs.realpathSync(path.join(fx.candidateRoot, 'node_modules'))) || 0,
});
const receiptOf = (fx: Fixture) => JSON.parse(fs.readFileSync(path.join(fx.candidateRoot, 'activation-receipt.json'), 'utf8'));
const inode = (directory: string) => String(fs.lstatSync(directory, { bigint: true }).ino);
const lastReceiptCode = (jobId: string) => {
    const rows = sourceUpdateJobsDb.listReceipts(jobId) as Array<{ facts_json: string }>;
    return JSON.parse(rows.at(-1)!.facts_json).code;
};

test('S8: with unchanged dependencies no full node_modules pass runs before the handoff; only server and client move', async () => {
    const fx = fixture();
    const origin = await originJob(fx);
    const liveInode = inode(path.join(fx.root, 'node_modules'));
    hashCounts.clear();
    const { job, run } = activate(fx);
    const context = await run();
    context.update.release();
    assert.deepEqual(nodeModulesCounts(fx), { live: 0, candidate: 0 });
    const receipt = receiptOf(fx);
    assert.equal(receipt.state, 'exchanged');
    assert.deepEqual(Object.keys(receipt.steps).sort(), ['client', 'server']);
    assert.equal(receipt.carried.nodeModules.originTransactionId, origin.transactionId);
    assert.equal(receipt.carried.nodeModules.bootId, BOOT);
    assert.equal(inode(path.join(fx.root, 'node_modules')), liveInode);
    assert.equal(sourceUpdateJobsDb.getById(job.jobId)?.state, 'runtime_verifying');
});

test('S8: dependencies changed (keys differ) → three generations exchanged with full hashes, as today', async () => {
    const fx = fixture({ ...KEY, sha256: '8'.repeat(64) });
    await originJob(fx);
    hashCounts.clear();
    const context = await activate(fx).run();
    context.update.release();
    assert.deepEqual(nodeModulesCounts(fx), { live: 2, candidate: 1 });
    const receipt = receiptOf(fx);
    assert.deepEqual(Object.keys(receipt.steps), ['nodeModules', 'server', 'client']);
    assert.equal(receipt.carryRefusal, 'key_mismatch');
    assert.equal(receipt.carried, undefined);
});

test('S8: no record (a node on an older release, or a host restart) → exchange as today', async () => {
    const fx = fixture();
    await originJob(fx, { record: false }); // the latest activated job has no record: an older job is never read
    hashCounts.clear();
    const context = await activate(fx).run();
    context.update.release();
    assert.deepEqual(nodeModulesCounts(fx), { live: 2, candidate: 1 });
    assert.equal(receiptOf(fx).carryRefusal, 'no_record');
});

test('S8: a record with a null key never carries', async () => {
    const fx = fixture();
    await originJob(fx, { key: null });
    const context = await activate(fx).run();
    context.update.release();
    assert.equal(receiptOf(fx).carryRefusal, 'record_key_null');
    assert.deepEqual(Object.keys(receiptOf(fx).steps), ['nodeModules', 'server', 'client']);
});

test('S8: node_modules touched between the plan and the handoff (same bytes) → automatic rollback, gate OPEN', async () => {
    const fx = fixture();
    await originJob(fx);
    const live = path.join(fx.root, 'node_modules');
    const before = { inode: inode(live), content: realIdentity.hashTree(live) };
    const touch: Handler = (original, ...args) => {
        const result = original(...args);
        const marker = path.join(live, 'marker.txt');
        fs.writeFileSync(marker, fs.readFileSync(marker)); // new change time, same content
        return result;
    };
    const { job, run } = activate(fx);
    await withInjections({ applySourceManifest: touch }, () => assert.rejects(run(), /dependency_carry_changed/));
    const journal = readJournal(fx);
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, rollbackReason: journal.rollbackReason },
        { state: 'OPEN', gateClosed: false, rollbackReason: 'activation_failed' });
    assert.equal(sourceUpdateJobsDb.getById(job.jobId)?.state, 'rolled_back');
    assert.equal(lastReceiptCode(job.jobId), 'dependency_carry_changed');
    assert.equal(sourceState(fx).atOriginal, true);
    assert.equal(inode(live), before.inode, 'rollback never moves a carried node_modules');
    assert.deepEqual(realIdentity.hashTree(live), before.content);
});

test('S8: node_modules content changed between the plan and the handoff → rollback fails closed, MANUAL', async () => {
    const fx = fixture();
    await originJob(fx);
    const edit: Handler = (original, ...args) => {
        const result = original(...args);
        fs.writeFileSync(path.join(fx.root, 'node_modules', 'marker.txt'), 'edited inside the closed gate\n');
        return result;
    };
    const { job, run } = activate(fx);
    await withInjections({ applySourceManifest: edit }, () => assert.rejects(run()));
    assert.equal(readJournal(fx).state, 'MANUAL');
    assert.equal(sourceUpdateJobsDb.getById(job.jobId)?.state, 'manual_recovery_required');
});

test('S8: NASSAJ_UPDATE_STAT_PROOFS=0 → exchange as today', async () => {
    const fx = fixture();
    await originJob(fx);
    process.env.NASSAJ_UPDATE_STAT_PROOFS = '0';
    try {
        const context = await activate(fx).run();
        context.update.release();
    } finally { delete process.env.NASSAJ_UPDATE_STAT_PROOFS; }
    assert.equal(receiptOf(fx).carryRefusal, 'disabled');
    assert.deepEqual(Object.keys(receiptOf(fx).steps), ['nodeModules', 'server', 'client']);
});
