/**
 * ADR-257 §1 (S8): the process facts of a carry on the REAL jobs table — the
 * plan before the gate, the advisory at adoption, the post-boot proof and the
 * D3 restatement of the record under the job that carried.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const sandbox = fs.mkdtempSync(path.join(process.env.TMPDIR!, 'dependency-carry-context-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = path.join(sandbox, 'db.sqlite');
process.env.JWT_SECRET ||= 'dependency-carry-context-test-secret-0123456789abcdef';

const { closeConnection, getConnection } = await import('@/modules/database/connection.js');
const { initializeDatabase } = await import('@/modules/database/init-db.js');
const { sourceUpdateJobsDb } = await import('@/modules/database/repositories/source-update-jobs.db.js');
const { appendLiveGenerationRecord, readLiveGenerationRecord, LIVE_GENERATIONS_SCHEMA } = await import(
    '../../scripts/lib/live-generation-record.mjs');
const { hashTree, readBootId, statTree } = await import('../../scripts/lib/source-update-tree-identity.mjs');
const { adoptionMayCarry, bootCarryProof, planActivationCarry } = await import('./dependency-carry-context.js');
await initializeDatabase();

after(() => {
    closeConnection();
    fs.rmSync(sandbox, { recursive: true, force: true });
});

const BOOT = readBootId();
const KEY = { schema: 'nassaj-dependency-key/v1', sha256: '6'.repeat(64) };
const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const ownerId = Number(getConnection().prepare('INSERT INTO users(username, password_hash, role) VALUES (?, ?, ?)')
    .run('s8-context-owner', 'not-a-secret', 'owner').lastInsertRowid);

function activatedJob(id: string) {
    const identity = { jobId: id, transactionId: `update-tx-${id}`, activationIdentitySha256: sha(id) };
    sourceUpdateJobsDb.createOrReuse({ id, ownerId, expectedVersion: '2.3.3.21', idempotencyKeyHash: sha(`key-${id}`),
        requestFingerprint: sha(`fp-${id}`), strategy: 'git-checkout-v2' });
    getConnection().prepare(`UPDATE source_update_jobs SET state = 'runtime_verifying', transaction_id = ?,
        activation_identity_sha256 = ? WHERE id = ?`).run(identity.transactionId, identity.activationIdentitySha256, id);
    assert.equal(sourceUpdateJobsDb.transitionActivation(identity, ['runtime_verifying'], 'activated'), true);
    return identity;
}

/** A project root whose node_modules has a record of this boot on its origin job, and a candidate that declares carry. */
async function project(name: string) {
    const root = path.join(sandbox, name);
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    const candidateRoot = path.join(root, 'candidate');
    fs.mkdirSync(path.join(candidateRoot, 'server'), { recursive: true });
    fs.writeFileSync(path.join(candidateRoot, 'server', 'BUILD_PROVENANCE.json'),
        JSON.stringify({ updateCapabilities: ['dependency-carry/v1'] }));
    const manifest = { txId: `update-next-${name}`, dependencyKey: KEY };
    const manifestBytes = JSON.stringify(manifest);
    fs.writeFileSync(path.join(candidateRoot, 'candidate-manifest.json'), manifestBytes, { mode: 0o600 });
    await sleep(25);
    const live = path.join(root, 'node_modules');
    const content = hashTree(live);
    const fingerprint = statTree(live);
    const directory = fs.lstatSync(live, { bigint: true });
    const origin = activatedJob(`origin-${name}`);
    const record = { schema: LIVE_GENERATIONS_SCHEMA, bootId: BOOT, nodeModules: { carried: false, carriedCount: 2,
        originTransactionId: origin.transactionId, originAtMs: Date.now(), sha256: content.sha256, files: content.files,
        dev: String(directory.dev), ino: String(directory.ino),
        fingerprint: { schema: fingerprint.schema, sha256: fingerprint.sha256, entries: fingerprint.entries }, dependencyKey: KEY } };
    appendLiveGenerationRecord({ jobs: sourceUpdateJobsDb, identity: origin, record });
    const action = { candidateRoot, manifestPath: path.join(candidateRoot, 'candidate-manifest.json'), manifestSha256: sha(manifestBytes) };
    return { root, live, manifest, action, record, serverDirectory: path.join(candidateRoot, 'server') };
}

const jobs = sourceUpdateJobsDb;

test('S8 plan before the gate: carries on the real record; a manifest whose bytes changed is a refusal', async () => {
    const fx = await project('plan');
    const plan = planActivationCarry({ jobs, projectRoot: fx.root, action: fx.action, env: {} });
    assert.equal(plan.carry, true);
    assert.equal(plan.carried.sha256, fx.record.nodeModules.sha256);
    const changed = planActivationCarry({ jobs, projectRoot: fx.root, action: { ...fx.action, manifestSha256: '0'.repeat(64) }, env: {} });
    assert.deepEqual(changed, { carry: false, reason: 'manifest_unreadable' });
    const localMain = planActivationCarry({ jobs, projectRoot: fx.root, action: fx.action, env: { NASSAJ_UPDATE_MODE: 'local-main' } });
    assert.deepEqual(localMain, { carry: false, reason: 'local_main' });
    const invalidMode = planActivationCarry({ jobs, projectRoot: fx.root, action: fx.action, env: { NASSAJ_UPDATE_MODE: 'other' } });
    assert.deepEqual(invalidMode, { carry: false, reason: 'local_main' });
});

test('S8 adoption (advisory): conditions 1–6 without a stat walk', async () => {
    const fx = await project('adoption');
    assert.equal(adoptionMayCarry({ jobs, projectRoot: fx.root, manifest: fx.manifest, serverDirectory: fx.serverDirectory, env: {} }), true);
    fs.writeFileSync(path.join(fx.live, 'pkg', 'stray.js'), 'x'); // only the walk before the gate sees this
    assert.equal(adoptionMayCarry({ jobs, projectRoot: fx.root, manifest: fx.manifest, serverDirectory: fx.serverDirectory, env: {} }), true);
    const other = { ...fx.manifest, dependencyKey: { ...KEY, sha256: '5'.repeat(64) } };
    assert.equal(adoptionMayCarry({ jobs, projectRoot: fx.root, manifest: other, serverDirectory: fx.serverDirectory, env: {} }), false);
    assert.equal(adoptionMayCarry({ jobs, projectRoot: fx.root, manifest: fx.manifest, serverDirectory: fx.serverDirectory,
        env: { NASSAJ_UPDATE_STAT_PROOFS: '0' } }), false);
});

test('S8 boot, same boot: proven by stat; the record is restated under the new job, carried, count + 1', async () => {
    const fx = await project('same-boot');
    const { carried } = planActivationCarry({ jobs, projectRoot: fx.root, action: fx.action, env: {} });
    const carry = bootCarryProof({ jobs, projectRoot: fx.root, env: {} });
    assert.deepEqual(carry.prove(fx.live, carried, fx.manifest), { sha256: carried.sha256, files: carried.files });
    assert.deepEqual(carry.fact(), { used: true, proof: 'stat' });
    const next = activatedJob('carried-same-boot');
    carry.restate({ identity: next });
    const read = readLiveGenerationRecord({ jobs, bootId: BOOT });
    assert.equal(read?.jobId, next.jobId);
    assert.deepEqual(read?.record, { ...fx.record, nodeModules: { ...fx.record.nodeModules, carried: true, carriedCount: 3 } });
});

test('S8 boot, another boot: hashed in full and no record is restated (the next update exchanges)', async () => {
    const fx = await project('other-boot');
    const { carried } = planActivationCarry({ jobs, projectRoot: fx.root, action: fx.action, env: {} });
    const carry = bootCarryProof({ jobs, projectRoot: fx.root, env: {} });
    carry.prove(fx.live, { ...carried, bootId: 'an-earlier-boot' }, fx.manifest);
    assert.deepEqual(carry.fact(), { used: true, proof: 'hash' });
    assert.equal(carry.restate({ identity: activatedJob('carried-other-boot') }), null);
    assert.equal(readLiveGenerationRecord({ jobs, bootId: BOOT }), null);
});

test('S8 boot, same boot: a write since the plan aborts startup (never a silent fallback)', async () => {
    const fx = await project('aborts');
    const { carried } = planActivationCarry({ jobs, projectRoot: fx.root, action: fx.action, env: {} });
    fs.writeFileSync(path.join(fx.live, 'pkg', 'stray.js'), 'x');
    const carry = bootCarryProof({ jobs, projectRoot: fx.root, env: {} });
    assert.throws(() => carry.prove(fx.live, carried, fx.manifest), /dependency_carry_changed/);
    assert.equal(carry.fact(), null);
});

test('S8 boot, same boot, no record to prove against (absent, or the database unreadable): the full hash decides', async () => {
    const fx = await project('no-record');
    const { carried } = planActivationCarry({ jobs, projectRoot: fx.root, action: fx.action, env: {} });
    activatedJob('newer-without-record'); // the most recent activated job carries no record
    const carry = bootCarryProof({ jobs, projectRoot: fx.root, env: {} });
    assert.deepEqual(carry.prove(fx.live, carried, fx.manifest), { sha256: carried.sha256, files: carried.files });
    assert.deepEqual(carry.fact(), { used: true, proof: 'hash' });
    assert.equal(carry.restate({ identity: activatedJob('carried-no-record') }), null);
    const cannotOpen = () => { throw new Error('SQLITE_CANTOPEN'); };
    const unreadable = { listCandidateRetentionReferences: cannotOpen, listReceipts: cannotOpen };
    const blind = bootCarryProof({ jobs: unreadable, projectRoot: fx.root, env: {} });
    assert.deepEqual(blind.prove(fx.live, carried, fx.manifest), { sha256: carried.sha256, files: carried.files });
    fs.writeFileSync(path.join(fx.live, 'pkg', 'index.js'), 'module.exports = 9;\n');
    assert.throws(() => bootCarryProof({ jobs: unreadable, projectRoot: fx.root, env: {} })
        .prove(fx.live, carried, fx.manifest), /dependency_carry_changed/);
});
