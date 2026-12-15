/**
 * ADR-252 S1 (T-2193): fewer tree identities, same proofs — on the real
 * in-process activation path (`executeSourceUpdateActivation`) and the
 * replacement process's post-boot pass (`verifyBootstrappedRuntime`).
 *
 * Every effect is real (git source apply, `mv --exchange`, the maintenance
 * gate, the jobs table). The tree-identity module is wrapped only to COUNT
 * hashes per directory; the digests themselves are the real ones.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import {
    VERSION, createActivationFixture, diskTempRoot, generationsAt, readJournal, sourceState,
} from '../../services/tests/source-activation-fixture.js';

type Fixture = ReturnType<typeof createActivationFixture>;
type AnyFunction = (...args: any[]) => any;
type Handler = (original: AnyFunction, ...args: any[]) => any;

const tmpDir = fs.mkdtempSync(path.join(diskTempRoot(), 'system-activation-hashing-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'db.sqlite');
process.env.JWT_SECRET ||= 'test-secret-for-system-activation-hashing-0123456789';

/**
 * Test seam passed to a parallel hash (a failing or hung child), or null for
 * the real one. A function picks the seam per call from the hashed directories.
 */
type ChildSeam = Record<string, unknown>;
let childOverride: ChildSeam | ((directories: Record<string, string>) => ChildSeam | null) | null = null;
/** realpath -> number of full hashes taken of that directory. */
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
        hashTree: (directory: string) => { countHash(directory); return realIdentity.hashTree(directory); },
        hashTreesInParallel: (directories: Record<string, string>, options: object = {}) => {
            for (const directory of Object.values(directories)) countHash(directory);
            const seam = typeof childOverride === 'function' ? childOverride(directories) : childOverride;
            return realIdentity.hashTreesInParallel(directories, { ...options, ...(seam || {}) });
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
const { executeSourceUpdateActivation } = await import('../system.js');
await initializeDatabase();

const fixtures: Fixture[] = [];
after(() => {
    for (const fixture of fixtures) fixture.cleanup();
    closeConnection();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

let ownerId = 0;
const createdJobs: string[] = [];
function job(fx: Fixture) {
    ownerId ||= Number(getConnection().prepare(
        `INSERT INTO users(username, password_hash, role) VALUES ('s1-owner', 'not-a-secret', 'owner')`,
    ).run().lastInsertRowid);
    for (const earlier of createdJobs) {
        getConnection().prepare(`UPDATE source_update_jobs SET state = 'failed'
            WHERE id = ? AND state NOT IN ('failed', 'rolled_back', 'manual_recovery_required')`).run(earlier);
    }
    const id = crypto.randomUUID();
    const strategy = 'git-checkout-v2' as const;
    sourceUpdateJobsDb.createOrReuse({
        id, ownerId, expectedVersion: VERSION, strategy,
        idempotencyKeyHash: hashSourceUpdateIdempotencyKey(id),
        requestFingerprint: sourceUpdateRequestFingerprint(ownerId, VERSION, strategy),
    });
    createdJobs.push(id);
    const activationIdentitySha256 = crypto.createHash('sha256').update(id).digest('hex');
    getConnection().prepare(`UPDATE source_update_jobs SET state = 'restart_queued', transaction_id = ?,
        activation_identity_sha256 = ?, release_commit = ? WHERE id = ?`)
        .run(fx.transactionId, activationIdentitySha256, fx.targetCommit, id);
    return { id, activationIdentitySha256, transactionId: fx.transactionId };
}

function fixture() {
    const created = createActivationFixture();
    fixtures.push(created);
    return created;
}

function activate(fx: Fixture, created: ReturnType<typeof job>) {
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
    return executeSourceUpdateActivation(row, resolved);
}

async function withInjections<T>(injected: Record<string, Handler>, body: () => Promise<T>): Promise<T> {
    for (const [name, handler] of Object.entries(injected)) handlers.set(name, handler);
    try { return await body(); } finally { handlers.clear(); }
}

const trees = (fx: Fixture) => ({
    live: { client: path.join(fx.root, 'dist'), server: path.join(fx.root, 'dist-server'), nodeModules: path.join(fx.root, 'node_modules') },
    candidate: { client: path.join(fx.candidateRoot, 'client'), server: path.join(fx.candidateRoot, 'server'),
        nodeModules: path.join(fx.candidateRoot, 'node_modules') },
});
/** Counts per directory, read by path (the directory, not the generation it holds). */
function countsFor(fx: Fixture) {
    const read = (directory: string) => hashCounts.get(fs.realpathSync(directory)) || 0;
    const { live, candidate } = trees(fx);
    return {
        live: Object.fromEntries(Object.entries(live).map(([name, directory]) => [name, read(directory)])),
        candidate: Object.fromEntries(Object.entries(candidate).map(([name, directory]) => [name, read(directory)])),
    };
}
const receiptOf = (fx: Fixture) => JSON.parse(fs.readFileSync(path.join(fx.candidateRoot, 'activation-receipt.json'), 'utf8'));
const RUNTIME_NODE_MODULES = 'Runtime nodeModules identity mismatch.';

test('S1: at most one hash per tree per phase; four node_modules passes from click to verified boot', async () => {
    const fx = fixture();
    const created = job(fx);
    hashCounts.clear();
    const context = await activate(fx, created);
    // Closed gate: live and candidate hashed once before the first rename; the live
    // paths once more by the full pre-handoff verify (they then hold the target).
    assert.deepEqual(countsFor(fx), {
        live: { client: 2, server: 2, nodeModules: 2 }, candidate: { client: 1, server: 1, nodeModules: 1 },
    });
    assert.equal(receiptOf(fx).state, 'exchanged');
    context.update.release();
    hashCounts.clear();
    // The replacement process: one full pass over each live tree, none of the old ones.
    const { identities } = await real.verifyBootstrappedRuntime({
        projectRoot: fx.root, candidateRoot: fx.candidateRoot, transactionId: fx.transactionId,
        releaseCommit: fx.targetCommit, version: VERSION, manifestPath: fx.manifestPath, manifestSha256: fx.manifestSha256,
    });
    assert.deepEqual(countsFor(fx), {
        live: { client: 1, server: 1, nodeModules: 1 }, candidate: { client: 0, server: 0, nodeModules: 0 },
    });
    const manifest = JSON.parse(fs.readFileSync(fx.manifestPath, 'utf8'));
    assert.deepEqual(identities, manifest.trees);
});

test('ADR-257 S5 (D3): the post-boot pass yields the node_modules fingerprint from that same pass, identities unchanged', async () => {
    const fx = fixture();
    const created = job(fx);
    const context = await activate(fx, created);
    context.update.release();
    hashCounts.clear();
    const startedBefore = Date.now();
    const { identities, nodeModulesPass } = await real.verifyBootstrappedRuntime({
        projectRoot: fx.root, candidateRoot: fx.candidateRoot, transactionId: fx.transactionId,
        releaseCommit: fx.targetCommit, version: VERSION, manifestPath: fx.manifestPath, manifestSha256: fx.manifestSha256,
    });
    assert.deepEqual(countsFor(fx).live, { client: 1, server: 1, nodeModules: 1 }, 'no extra node_modules pass');
    const manifest = JSON.parse(fs.readFileSync(fx.manifestPath, 'utf8'));
    assert.deepEqual(identities, manifest.trees, 'runtimeIdentities keep their exact shape');
    const liveNodeModules = path.join(fx.root, 'node_modules');
    const directory = fs.lstatSync(liveNodeModules, { bigint: true });
    assert.equal(nodeModulesPass.sha256, manifest.trees.nodeModules.sha256);
    assert.equal(nodeModulesPass.files, manifest.trees.nodeModules.files);
    assert.deepEqual([nodeModulesPass.dev, nodeModulesPass.ino], [directory.dev, directory.ino]);
    assert.deepEqual(nodeModulesPass.fingerprint, realIdentity.statTree(liveNodeModules));
    assert.ok(nodeModulesPass.startedAtMs >= startedBefore && nodeModulesPass.startedAtMs <= Date.now());
});

test('S1 (H2): content changed after the pre-hash, before the rename, is caught by the pre-handoff verify and rolled back', async () => {
    const fx = fixture();
    const created = job(fx);
    const previousNodeModules = realIdentity.hashTree(path.join(fx.root, 'node_modules'));
    // The apply runs after the in-gate hash and before the exchange.
    const tamper: Handler = (original, ...args) => {
        const result = original(...args);
        fs.writeFileSync(path.join(fx.candidateRoot, 'node_modules', 'late-writer.txt'), 'changed after the pre-hash\n');
        return result;
    };
    await withInjections({ applySourceManifest: tamper }, () => assert.rejects(activate(fx, created), (error: Error) => {
        assert.equal(error.message, RUNTIME_NODE_MODULES);
        return true;
    }));
    const journal = readJournal(fx);
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, owner: journal.owner, degraded: journal.degraded ?? null },
        { state: 'OPEN', gateClosed: false, owner: null, degraded: null });
    assert.equal(journal.rollbackReason, 'activation_failed', 'an automatic rollback, not a reopen or MANUAL');
    assert.equal(sourceUpdateJobsDb.getById(created.id)?.state, 'rolled_back');
    assert.deepEqual(realIdentity.hashTree(path.join(fx.root, 'node_modules')), previousNodeModules);
    assert.notEqual(generationsAt(fx), 'target');
    assert.equal(sourceState(fx).atOriginal, true);
    assert.equal(receiptOf(fx).state, 'rolled_back');
});

test('S1 (H1): live node_modules changed before the gate closed is what the rollback restores', async () => {
    const fx = fixture();
    const created = job(fx);
    const unchanged = realIdentity.hashTree(path.join(fx.root, 'node_modules'));
    // The write-free plan is the last step before beginUpdate.
    const changeLive: Handler = (original, ...args) => {
        const result = original(...args);
        fs.writeFileSync(path.join(fx.root, 'node_modules', 'installed-late.txt'), 'a package installed before the click\n');
        return result;
    };
    const failVerify: Handler = () => { throw new Error(RUNTIME_NODE_MODULES); };
    await withInjections({ planSourceManifest: changeLive, verifyRuntimeIdentities: failVerify },
        () => assert.rejects(activate(fx, created), /Runtime nodeModules identity mismatch/));
    const changed = realIdentity.hashTree(path.join(fx.root, 'node_modules'));
    assert.notDeepEqual(changed, unchanged);
    assert.deepEqual(receiptOf(fx).previous.nodeModules, changed, 'receipt.previous is the in-gate live hash');
    const journal = readJournal(fx);
    assert.equal(journal.state, 'OPEN');
    assert.equal(journal.rollbackReason, 'activation_failed');
    assert.equal(sourceUpdateJobsDb.getById(created.id)?.state, 'rolled_back');
    assert.equal(fs.readFileSync(path.join(fx.root, 'node_modules', 'installed-late.txt'), 'utf8'),
        'a package installed before the click\n');
});

const fakeChild = (source: string) => [process.execPath, '-e', source];
async function withChild<T>(override: NonNullable<typeof childOverride>, body: () => Promise<T>): Promise<T> {
    childOverride = override;
    try { return await body(); } finally { childOverride = null; }
}

test('qa-critic I1: a live tree changed between the source apply and the exchange is what the rollback restores', async () => {
    const fx = fixture();
    const created = job(fx);
    // The apply runs after the candidate pass at gate close and before the live pass.
    const changeLive: Handler = (original, ...args) => {
        const result = original(...args);
        fs.writeFileSync(path.join(fx.root, 'node_modules', 'written-in-the-gate.txt'), 'changed inside the closed gate\n');
        return result;
    };
    const failVerify: Handler = () => { throw new Error(RUNTIME_NODE_MODULES); };
    await withInjections({ applySourceManifest: changeLive, verifyRuntimeIdentities: failVerify },
        () => assert.rejects(activate(fx, created), /Runtime nodeModules identity mismatch/));
    const changed = realIdentity.hashTree(path.join(fx.root, 'node_modules'));
    assert.deepEqual(receiptOf(fx).previous.nodeModules, changed, 'receipt.previous is the live hash taken after the apply');
    const journal = readJournal(fx);
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, rollbackReason: journal.rollbackReason },
        { state: 'OPEN', gateClosed: false, rollbackReason: 'activation_failed' }, 'automatic rollback, not MANUAL');
    assert.equal(sourceUpdateJobsDb.getById(created.id)?.state, 'rolled_back');
    assert.equal(fs.existsSync(path.join(fx.root, 'node_modules', 'written-in-the-gate.txt')), true);
});

const HUNG_CHILD = { childCommand: fakeChild('setTimeout(() => {}, 60000)'), timeoutMs: 200 };

test('qa-critic M1 (S3): a hash child past its timeout on the pre-gate candidate pass fails the job, gate never closed', async () => {
    const fx = fixture();
    const created = job(fx);
    const journalBefore = readJournal(fx);
    await withChild(HUNG_CHILD, () => assert.rejects(activate(fx, created), /Tree hash child timed out/));
    assert.deepEqual(readJournal(fx), journalBefore, 'the gate never closed: not one journal write');
    assert.equal(sourceUpdateJobsDb.getById(created.id)?.state, 'failed');
    assert.equal(sourceState(fx).atOriginal, true);
});

test('qa-critic M1 (S3): a hash child timeout at the live hash right before the exchange reopens the gate automatically', async () => {
    const fx = fixture();
    const created = job(fx);
    const receipt = path.join(fx.candidateRoot, 'activation-receipt.json');
    // Only the live pass taken before the first rename (no receipt yet) hangs.
    const liveBeforeExchange = (directories: Record<string, string>) =>
        Object.keys(directories).every((key) => key.startsWith('live:')) && !fs.existsSync(receipt) ? HUNG_CHILD : null;
    await withChild(liveBeforeExchange, () => assert.rejects(activate(fx, created), /Tree hash child timed out/));
    const journal = readJournal(fx);
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, owner: journal.owner,
        rollbackReason: journal.rollbackReason, recovery: journal.recovery ?? null, degraded: journal.degraded ?? null },
    { state: 'OPEN', gateClosed: false, owner: null, rollbackReason: 'activation_failed', recovery: null, degraded: null },
    'a clean automatic rollback, not MANUAL and not a reopen after a failed rollback');
    assert.equal(sourceUpdateJobsDb.getById(created.id)?.state, 'rolled_back');
    assert.equal(sourceState(fx).atOriginal, true);
    assert.notEqual(generationsAt(fx), 'target');
});

test('qa-critic L1: a hash child failure hashes in full, warns, and marks hashFallback beside the stage marks only', async () => {
    const fx = fixture();
    const created = job(fx);
    const warn = mock.method(console, 'warn', () => {});
    try {
        const context = await withChild({ childCommand: fakeChild('') }, () => activate(fx, created));
        context.update.release();
        const receipt = receiptOf(fx);
        assert.equal(receipt.stageTimings.hashFallback, true);
        assert.equal(receipt.state, 'exchanged');
        assert.ok(warn.mock.callCount() >= 1, 'each fallback logs a warning');
        const boot = await withChild({ childCommand: fakeChild('') }, () => real.verifyBootstrappedRuntime({
            projectRoot: fx.root, candidateRoot: fx.candidateRoot, transactionId: fx.transactionId,
            releaseCommit: fx.targetCommit, version: VERSION, manifestPath: fx.manifestPath, manifestSha256: fx.manifestSha256,
        }));
        assert.equal(boot.hashFallback, true);
        const manifest = JSON.parse(fs.readFileSync(fx.manifestPath, 'utf8'));
        assert.deepEqual(boot.identities, manifest.trees, 'the digested identities carry no fallback fact');
    } finally { warn.mock.restore(); }
});
