/**
 * ADR-257 §1 (S8): the activation library with `node_modules` carried over.
 * Exactly server and client are exchanged; the plan is durable before the
 * first rename and read back, never re-decided; every proof of the carried
 * tree is either the caller's stat proof or, by default, a full hash.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { proveCarriedByStat } from './dependency-carry.mjs';
import {
    exchangeGenerations, hashActivationTrees, inspectGitRuntimeRecovery, rollbackGenerations, validateCandidate,
    verifyBootstrappedRuntime, verifyRuntimeIdentities,
} from './source-update-activation.mjs';
import { hashTree, readBootId, statTree } from './source-update-tree-identity.mjs';

const BOOT = readBootId();
const RELEASE = 'a'.repeat(40);
const VERSION = '1.44.0.2';
const TX = 'update-carry-abcdefgh';
const sha = (value) => createHash('sha256').update(value).digest('hex');

function generation(directory, name, content, provenance = null) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, `${name}.txt`), content);
    if (provenance) writeFileSync(path.join(directory, 'BUILD_PROVENANCE.json'), `${JSON.stringify(provenance)}\n`);
}

function swap(left, right) {
    const temporary = `${left}.swap`;
    renameSync(left, temporary); renameSync(right, left); renameSync(temporary, right);
}

/** Live trees at the previous release, a sealed candidate, and the record that vouches for live node_modules. */
function fixture(t) {
    const projectRoot = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'nassaj-activation-carry-'));
    t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
    const candidateRoot = path.join(projectRoot, '.git', 'nassaj-source-update', 'candidates', TX);
    mkdirSync(candidateRoot, { recursive: true });
    const builds = { client: 'b'.repeat(64), server: 'c'.repeat(64) };
    generation(path.join(candidateRoot, 'client'), 'client', 'new', { commit: RELEASE, version: VERSION, buildId: builds.client });
    generation(path.join(candidateRoot, 'server'), 'server', 'new', { commit: RELEASE, version: VERSION, buildId: builds.server,
        updateCapabilities: ['dependency-carry/v1'] });
    generation(path.join(candidateRoot, 'node_modules'), 'dependency', 'reinstalled');
    generation(path.join(projectRoot, 'dist'), 'client', 'old', { commit: 'd'.repeat(40), version: '1.44.0.1', buildId: 'e'.repeat(64) });
    generation(path.join(projectRoot, 'dist-server'), 'server', 'old', { commit: 'd'.repeat(40), version: '1.44.0.1', buildId: 'f'.repeat(64) });
    generation(path.join(projectRoot, 'node_modules'), 'dependency', 'installed');
    const dependencyKey = { schema: 'nassaj-dependency-key/v1', sha256: '9'.repeat(64) };
    const manifest = { schemaVersion: 1, txId: TX, releaseCommit: RELEASE, version: VERSION, clientBuildId: builds.client,
        serverBuildId: builds.server, sourceProvenance: { kind: 'git-worktree', commit: RELEASE, clean: true },
        artifacts: { client: { commit: RELEASE, buildId: builds.client }, server: { commit: RELEASE, buildId: builds.server },
            nodeModules: { commit: RELEASE } },
        trees: Object.fromEntries([['client', 'client'], ['server', 'server'], ['nodeModules', 'node_modules']]
            .map(([name, directory]) => [name, hashTree(path.join(candidateRoot, directory))])),
        dependencyKey };
    const manifestPath = path.join(candidateRoot, 'candidate-manifest.json');
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
    const live = path.join(projectRoot, 'node_modules');
    const content = hashTree(live);
    const fingerprint = statTree(live);
    const directory = lstatSync(live, { bigint: true });
    const record = { schema: 'nassaj-live-generations/v1', bootId: BOOT, nodeModules: { carried: false, carriedCount: 0,
        originTransactionId: 'update-origin-1', originAtMs: Date.now(), sha256: content.sha256, files: content.files,
        dev: String(directory.dev), ino: String(directory.ino),
        fingerprint: { schema: fingerprint.schema, sha256: fingerprint.sha256, entries: fingerprint.entries }, dependencyKey } };
    const carried = { originTransactionId: 'update-origin-1', sha256: content.sha256, files: content.files,
        dev: String(directory.dev), ino: String(directory.ino), fingerprintSha256: fingerprint.sha256, bootId: BOOT };
    const options = { projectRoot, candidateRoot, manifestPath, transactionId: TX, releaseCommit: RELEASE, version: VERSION };
    return { projectRoot, candidateRoot, manifest, manifestPath, options, live, record, carried,
        liveRecord: { jobId: 'job-origin', record }, receiptFile: path.join(candidateRoot, 'activation-receipt.json') };
}

const readReceipt = (value) => JSON.parse(readFileSync(value.receiptFile, 'utf8'));
const inode = (directory) => String(lstatSync(directory, { bigint: true }).ino);
const statProof = (value) => (directory, carried) => proveCarriedByStat({ carried, liveRecord: value.liveRecord,
    manifest: value.manifest, liveNodeModules: directory, bootId: BOOT });
const carriedIdentity = (value) => ({ sha256: value.carried.sha256, files: value.carried.files });

test('S8: a carried activation exchanges exactly server and client; node_modules keeps its directory object', (t) => {
    const value = fixture(t);
    const before = { ino: inode(value.live), fingerprint: statTree(value.live).sha256 };
    const validation = validateCandidate({ ...value.options, carried: value.carried });
    assert.deepEqual([...validation.names], ['server', 'client']);
    const moved = [];
    const receipt = exchangeGenerations(validation, { exchange: (left, right) => { moved.push(path.basename(left)); swap(left, right); },
        names: ['server', 'client'] });
    assert.deepEqual(moved, ['dist-server', 'dist']);
    assert.equal(receipt.state, 'exchanged');
    assert.deepEqual(Object.keys(receipt.steps).sort(), ['client', 'server']);
    assert.deepEqual(Object.keys(receipt.previous).sort(), ['client', 'server']);
    assert.deepEqual(readReceipt(value).carried, { nodeModules: value.carried });
    assert.deepEqual({ ino: inode(value.live), fingerprint: statTree(value.live).sha256 }, before);
    assert.equal(readFileSync(path.join(value.projectRoot, 'dist', 'client.txt'), 'utf8'), 'new');
});

test('S8: `carried` is durable before the first rename', (t) => {
    const value = fixture(t);
    const validation = validateCandidate({ ...value.options, carried: value.carried });
    const seen = [];
    exchangeGenerations(validation, { exchange: (left, right) => { seen.push(readReceipt(value).carried); swap(left, right); } });
    assert.deepEqual(seen[0], { nodeModules: value.carried });
});

test('S8: a carried plan refuses an exchange that names node_modules', (t) => {
    const value = fixture(t);
    const validation = validateCandidate({ ...value.options, carried: value.carried });
    assert.throws(() => exchangeGenerations(validation, { exchange: swap, names: ['nodeModules', 'server', 'client'] }),
        /generation selection invalid/);
});

test('S8 before the handoff: verifyRuntimeIdentities proves the carried tree by the caller\'s stat proof', async (t) => {
    const value = fixture(t);
    const validation = validateCandidate({ ...value.options, carried: value.carried });
    exchangeGenerations(validation, { exchange: swap });
    const identities = verifyRuntimeIdentities(validation, { proveCarried: statProof(value) });
    assert.deepEqual(identities, { client: value.manifest.trees.client, server: value.manifest.trees.server,
        nodeModules: carriedIdentity(value) });
    await sleep(25);
    writeFileSync(path.join(value.live, 'dependency.txt'), 'installed');
    assert.throws(() => verifyRuntimeIdentities(validation, { proveCarried: statProof(value) }), /dependency_carry_changed/);
    assert.deepEqual(verifyRuntimeIdentities(validation).nodeModules, carriedIdentity(value), 'default: full hash, same bytes');
    writeFileSync(path.join(value.live, 'dependency.txt'), 'edited');
    assert.throws(() => verifyRuntimeIdentities(validation), /dependency_carry_changed/);
});

for (const boundary of ['server', 'client']) {
    test(`S8: a crash right after the ${boundary} rename resumes from the receipt's plan, never deciding again`, (t) => {
        const value = fixture(t);
        const validation = validateCandidate({ ...value.options, carried: value.carried });
        assert.throws(() => exchangeGenerations(validation, { exchange: swap,
            afterExchange(name) { if (name === boundary) throw new Error('crash-after-rename'); } }), /crash-after-rename/);
        assert.equal(readReceipt(value).steps[boundary].state, 'forward_intent');
        const resumed = validateCandidate(value.options); // a new process: no plan but the receipt's
        assert.deepEqual(resumed.carried, value.carried);
        assert.equal(exchangeGenerations(resumed, { exchange: swap }).state, 'exchanged');
        assert.equal(readReceipt(value).steps.nodeModules, undefined);
        assert.deepEqual(verifyRuntimeIdentities(resumed).nodeModules, carriedIdentity(value));
    });
}

test('S8: a receipt without `carried` is never turned into a carry by a later plan', (t) => {
    const value = fixture(t);
    exchangeGenerations(validateCandidate(value.options), { exchange: swap, names: ['nodeModules'] });
    const resumed = validateCandidate({ ...value.options, carried: value.carried });
    assert.equal(resumed.carried, null);
    assert.deepEqual([...resumed.names], ['nodeModules', 'server', 'client']);
});

test('S8 rollback: node_modules is never moved; client and server return by full hashes', (t) => {
    const value = fixture(t);
    const before = { ino: inode(value.live), fingerprint: statTree(value.live).sha256 };
    const previous = { client: hashTree(path.join(value.projectRoot, 'dist')), server: hashTree(path.join(value.projectRoot, 'dist-server')) };
    const validation = validateCandidate({ ...value.options, carried: value.carried });
    exchangeGenerations(validation, { exchange: swap });
    const moved = [];
    const receipt = rollbackGenerations(validation, { exchange: (left, right) => { moved.push(path.basename(left)); swap(left, right); } });
    assert.equal(receipt.state, 'rolled_back');
    assert.deepEqual(moved, ['dist', 'dist-server']);
    assert.deepEqual({ ino: inode(value.live), fingerprint: statTree(value.live).sha256 }, before);
    assert.deepEqual(hashTree(path.join(value.projectRoot, 'dist')), previous.client);
    assert.deepEqual(hashTree(path.join(value.projectRoot, 'dist-server')), previous.server);
});

test('S8 rollback: a carried tree whose content changed fails closed after client and server returned', (t) => {
    const value = fixture(t);
    const validation = validateCandidate({ ...value.options, carried: value.carried });
    exchangeGenerations(validation, { exchange: swap });
    writeFileSync(path.join(value.live, 'dependency.txt'), 'edited');
    assert.throws(() => rollbackGenerations(validation, { exchange: swap }), /dependency_carry_changed/);
    assert.equal(readFileSync(path.join(value.projectRoot, 'dist', 'client.txt'), 'utf8'), 'old');
    assert.notEqual(readReceipt(value).state, 'rolled_back');
});

test('S8 boot: the plan comes from the receipt; only client and server are hashed; node_modules by the proof hook', async (t) => {
    const value = fixture(t);
    exchangeGenerations(validateCandidate({ ...value.options, carried: value.carried }), { exchange: swap });
    const steps = {};
    const step = (name, fn) => { const result = fn(); steps[name] = result; return result; };
    const proofs = [];
    const booted = await verifyBootstrappedRuntime(value.options, { step,
        proveCarried: (directory, carried) => { proofs.push(carried); return statProof(value)(directory, carried); } });
    assert.deepEqual(Object.keys((await steps.hash_live_trees).live).sort(), ['client', 'server']);
    assert.equal(Object.hasOwn(steps, 'exchange_client'), false);
    assert.deepEqual(proofs, [value.carried]);
    assert.deepEqual(booted.identities.nodeModules, carriedIdentity(value));
    assert.equal(booted.nodeModulesPass, null);
    assert.deepEqual(booted.carried, value.carried);
});

test('S8 boot: without a proof hook the carried tree is hashed in full, and a changed one aborts', async (t) => {
    const value = fixture(t);
    exchangeGenerations(validateCandidate({ ...value.options, carried: value.carried }), { exchange: swap });
    assert.deepEqual((await verifyBootstrappedRuntime(value.options)).identities.nodeModules, carriedIdentity(value));
    writeFileSync(path.join(value.live, 'dependency.txt'), 'edited');
    await assert.rejects(verifyBootstrappedRuntime(value.options), /dependency_carry_changed/);
});

test('S8 non-carry: a refused carry records its reason and exchanges three generations exactly as today', (t) => {
    const value = fixture(t);
    const validation = validateCandidate({ ...value.options, carryRefusal: 'key_mismatch' });
    const receipt = exchangeGenerations(validation, { exchange: swap });
    assert.deepEqual(Object.keys(receipt.steps), ['nodeModules', 'server', 'client']);
    assert.equal(readReceipt(value).carryRefusal, 'key_mismatch');
    assert.equal(readReceipt(value).carried, undefined);
    assert.deepEqual(verifyRuntimeIdentities(validation).nodeModules, value.manifest.trees.nodeModules);
    assert.equal(validateCandidate(value.options).carryRefusal, 'key_mismatch', 'the boot reads the reason back');
});

test('S8: a malformed carried plan, given or read back, fails closed', (t) => {
    const value = fixture(t);
    assert.throws(() => validateCandidate({ ...value.options, carried: { ...value.carried, files: -1 } }), /carried plan is invalid/);
    exchangeGenerations(validateCandidate({ ...value.options, carried: value.carried }), { exchange: swap });
    const receipt = readReceipt(value);
    receipt.carried.nodeModules.sha256 = 'not-a-digest';
    writeFileSync(value.receiptFile, JSON.stringify(receipt), { mode: 0o600 });
    assert.throws(() => validateCandidate(value.options), /carried plan is invalid/);
});

test('S8: hashActivationTrees hashes only the names it is given', async (t) => {
    const value = fixture(t);
    const hashed = await hashActivationTrees({ projectRoot: value.projectRoot, candidateRoot: value.candidateRoot,
        sides: ['candidate', 'live'], names: ['server', 'client'] });
    assert.deepEqual(Object.keys(hashed.candidate).sort(), ['client', 'server']);
    assert.deepEqual(Object.keys(hashed.live).sort(), ['client', 'server']);
});

/** A carried activation brought to the exact durable state recovery reads. */
function recoveryFixture(t, { rolledBack = false } = {}) {
    const value = fixture(t);
    const git = (...args) => execFileSync('git', args, { cwd: value.projectRoot, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'previous');
    const originalHead = git('rev-parse', 'HEAD');
    for (const directory of ['dist', 'dist-server']) {
        const file = path.join(value.projectRoot, directory, 'BUILD_PROVENANCE.json');
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), commit: originalHead }));
    }
    const action = { schema: 'nassaj-source-update-activation/v1', transactionId: TX, originalHead, targetCommit: RELEASE,
        version: VERSION, manifestPath: value.manifestPath, manifestSha256: sha(readFileSync(value.manifestPath)),
        expectedServerBuildId: value.manifest.serverBuildId };
    writeFileSync(path.join(value.candidateRoot, 'activation-action.json'), `${JSON.stringify(action)}\n`, { mode: 0o600 });
    const validation = validateCandidate({ ...value.options, carried: value.carried });
    exchangeGenerations(validation, { exchange: swap });
    if (rolledBack) rollbackGenerations(validation, { exchange: swap });
    const identities = rolledBack ? null : verifyRuntimeIdentities(validation);
    const facts = JSON.stringify({ runtimeIdentities: identities });
    const job = { id: 'carried-job', strategy: 'git-checkout-v2', state: 'runtime_verifying', transaction_id: TX,
        activation_identity_sha256: sha(JSON.stringify(action)), release_commit: RELEASE, expected_version: VERSION,
        expected_server_build_id: value.manifest.serverBuildId, expected_client_build_id: value.manifest.clientBuildId };
    const journal = rolledBack
        ? { state: 'OPEN', gateClosed: false, transactionId: TX, databaseState: 'PRE_CANDIDATE', recovery: 'ROLLED_BACK' }
        : { state: 'OPEN', gateClosed: false, phase: 'ACTIVE_VERIFIED', transactionId: TX, runtimeIdentities: identities,
            identity: { originalHead, targetCommit: RELEASE, expectedVersion: VERSION } };
    const runtime = rolledBack
        ? { commit: originalHead, serverBuildId: 'f'.repeat(64), clientBuildId: 'e'.repeat(64) }
        : { commit: RELEASE, serverBuildId: job.expected_server_build_id, clientBuildId: job.expected_client_build_id };
    return { ...value, input: { projectRoot: value.projectRoot, controlRoot: path.dirname(path.dirname(value.candidateRoot)),
        job, journal, runtime, receipts: [{ job_id: job.id, phase: 'runtime_verifying', kind: 'done', facts_json: facts,
            facts_sha256: sha(facts) }] } };
}

test('S8 recovery: a carried activation is recovered `activated` by a full hash of the carried tree', (t) => {
    const value = recoveryFixture(t);
    const outcome = inspectGitRuntimeRecovery(value.input);
    assert.equal(outcome.next, 'activated');
    assert.deepEqual(outcome.runtimeIdentities.nodeModules, carriedIdentity(value));
});

test('S8 recovery: an edited carried tree leaves the job unresolved', (t) => {
    const value = recoveryFixture(t);
    writeFileSync(path.join(value.live, 'dependency.txt'), 'edited');
    assert.equal(inspectGitRuntimeRecovery(value.input).next, null);
});

test('S8 recovery: a carried rollback is recovered `rolled_back`; an edited carried tree is not', (t) => {
    const value = recoveryFixture(t, { rolledBack: true });
    const outcome = inspectGitRuntimeRecovery(value.input);
    assert.equal(outcome.next, 'rolled_back');
    assert.deepEqual(outcome.runtimeIdentities.nodeModules, carriedIdentity(value));
    writeFileSync(path.join(value.live, 'dependency.txt'), 'edited');
    assert.equal(inspectGitRuntimeRecovery(value.input).next, null);
});
