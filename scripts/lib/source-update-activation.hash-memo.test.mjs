/**
 * B-1954 guarantees, restated for ADR-252 S1 (which replaced the per-step
 * node_modules memo with one hash per tree per phase and an in-memory rename
 * proof): no tree is walked that the decision does not need, a digest follows
 * its directory across an exchange, and a wrong tree is still refused.
 *
 * "Not walked" is proven without a spy: a FIFO is a tripwire, because
 * `hashTree` refuses any special file. A walk of a tree holding one throws.
 * The exact pass counts (four node_modules passes, click to verified boot) are
 * asserted in server/routes/tests/system-activation-tree-hashing.test.ts.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { hashTree } from './source-update-tree-identity.mjs';
import {
    exchangeGenerations, hashActivationTrees, validateCandidate, verifyBootstrappedRuntime, verifyRuntimeIdentities,
} from './source-update-activation.mjs';

const COMMIT = 'a'.repeat(40);
const VERSION = '1.44.0.2';
const TX = 'update-abcdefghijklmnop';

function generation(directory, name, content, provenance = null) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, `${name}.txt`), content);
    if (provenance) writeFileSync(path.join(directory, 'BUILD_PROVENANCE.json'), `${JSON.stringify(provenance)}\n`);
}

function swap(left, right) {
    const temporary = `${left}.swap`;
    renameSync(left, temporary); renameSync(right, left); renameSync(temporary, right);
}

/** A special file: any later full walk of `directory` throws. */
function tripwire(directory) {
    const result = spawnSync('mkfifo', [path.join(directory, 'tripwire.fifo')]);
    assert.equal(result.status, 0, 'mkfifo is available');
}

/** Candidate trees (new) beside live trees (old), with the sealed candidate manifest. */
function fixture() {
    const projectRoot = mkdtempSync(path.join(os.tmpdir(), 'nassaj-hash-memo-'));
    const candidateRoot = path.join(projectRoot, '.git', 'nassaj-source-update', 'candidates', TX);
    mkdirSync(candidateRoot, { recursive: true });
    const provenance = (buildId) => ({ commit: COMMIT, version: VERSION, buildId });
    generation(path.join(candidateRoot, 'client'), 'client', 'new', provenance('b'.repeat(64)));
    generation(path.join(candidateRoot, 'server'), 'server', 'new', provenance('c'.repeat(64)));
    generation(path.join(candidateRoot, 'node_modules'), 'dependency', 'new');
    generation(path.join(projectRoot, 'dist'), 'client', 'old', { commit: 'd'.repeat(40), version: '1', buildId: 'e'.repeat(64) });
    generation(path.join(projectRoot, 'dist-server'), 'server', 'old', { commit: 'd'.repeat(40), version: '1', buildId: 'f'.repeat(64) });
    generation(path.join(projectRoot, 'node_modules'), 'dependency', 'old');
    const manifest = {
        schemaVersion: 1, txId: TX, releaseCommit: COMMIT, version: VERSION,
        clientBuildId: 'b'.repeat(64), serverBuildId: 'c'.repeat(64),
        sourceProvenance: { kind: 'git-worktree', commit: COMMIT, clean: true },
        artifacts: {
            client: { commit: COMMIT, buildId: 'b'.repeat(64) },
            server: { commit: COMMIT, buildId: 'c'.repeat(64) },
            nodeModules: { commit: COMMIT },
        },
        trees: Object.fromEntries([['client', 'client'], ['server', 'server'], ['nodeModules', 'node_modules']]
            .map(([name, directory]) => [name, hashTree(path.join(candidateRoot, directory))])),
    };
    const manifestPath = path.join(candidateRoot, 'candidate-manifest.json');
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
    const options = { projectRoot, candidateRoot, manifestPath, transactionId: TX, releaseCommit: COMMIT, version: VERSION };
    return { projectRoot, candidateRoot, options, manifest };
}

const cleanup = (value) => rmSync(value.projectRoot, { recursive: true, force: true });

test('validateCandidate does not walk a live tree when the pending candidate already matches', () => {
    const value = fixture();
    try {
        tripwire(path.join(value.projectRoot, 'node_modules'));
        assert.doesNotThrow(() => validateCandidate(value.options));
    } finally { cleanup(value); }
});

test('validateCandidate does not re-walk a candidate tree this phase already hashed', async () => {
    const value = fixture();
    try {
        const hashed = await hashActivationTrees({ ...value.options, sides: ['candidate'] });
        // Added after the pass: a walk now would throw; the unmoved digest stands in for it.
        tripwire(path.join(value.candidateRoot, 'node_modules'));
        assert.doesNotThrow(() => validateCandidate({ ...value.options, treeDigests: { candidate: hashed.candidate } }));
    } finally { cleanup(value); }
});

test('the exchange reuses this phase\'s digests across the rename; the pre-handoff full pass still refuses a changed tree', async () => {
    const value = fixture();
    try {
        const hashed = await hashActivationTrees(value.options);
        const validation = validateCandidate({ ...value.options, treeDigests: { candidate: hashed.candidate } });
        // A write after the pass is invisible to the exchange (no re-walk; the digest moved with its directory) ...
        writeFileSync(path.join(value.candidateRoot, 'node_modules', 'late-writer'), 'after the pass');
        assert.equal(exchangeGenerations(validation, { exchange: swap, liveDigests: hashed.live, renames: [] }).state, 'exchanged');
        // ... and is caught by the fresh full pass the activation runs before the handoff.
        const promoted = await hashActivationTrees({ ...value.options, sides: ['live'] });
        assert.throws(() => verifyRuntimeIdentities(validation, { digests: promoted.live }), /Runtime nodeModules identity mismatch/);
    } finally { cleanup(value); }
});

test('a digest whose directory has since moved is never reused (re-hashed in full)', async () => {
    const value = fixture();
    try {
        const before = await hashActivationTrees({ ...value.options, sides: ['live'] });
        const validation = validateCandidate(value.options);
        exchangeGenerations(validation, { exchange: swap });
        // `before.live` names the OLD trees' directory objects, now at the candidate path.
        assert.deepEqual(verifyRuntimeIdentities(validation, { digests: before.live }), value.manifest.trees);
    } finally { cleanup(value); }
});

test('the boot runs named, timed steps in order and never walks the old generation', async () => {
    const value = fixture();
    try {
        // Pre-restart: the new activator exchanged all three generations.
        exchangeGenerations(validateCandidate(value.options), { exchange: swap });
        tripwire(path.join(value.candidateRoot, 'node_modules')); // the old generation now lives here
        const steps = [];
        const prepared = [];
        const { identities } = await verifyBootstrappedRuntime(value.options, {
            beforeClientExchange: (validation) => prepared.push(validation.candidates.client),
            step: (name, fn) => { steps.push(name); return fn(); },
        });
        // ADR-257 §4 (S3′): the client is already exchanged, so no boot asset preparation.
        assert.deepEqual(steps, ['hash_live_trees', 'validate_candidate', 'verify_runtime_identities']);
        assert.equal(prepared.length, 0);
        assert.deepEqual(identities, value.manifest.trees);
    } finally { cleanup(value); }
});

test('an older activator\'s server_exchanged receipt prepares the boot client assets, then exchanges the client', async () => {
    const value = fixture();
    try {
        exchangeGenerations(validateCandidate(value.options), { exchange: swap, names: ['server', 'nodeModules'] });
        const steps = [];
        const prepared = [];
        const { identities } = await verifyBootstrappedRuntime(value.options, {
            beforeClientExchange: (validation) => prepared.push(validation.candidates.client),
            step: (name, fn) => { steps.push(name); return fn(); },
        });
        assert.deepEqual(steps, ['hash_live_trees', 'validate_candidate', 'prepare_client_assets', 'exchange_client',
            'verify_runtime_identities']);
        assert.equal(prepared.length, 1);
        assert.deepEqual(identities, value.manifest.trees);
    } finally { cleanup(value); }
});

test('the boot still refuses a runtime tree that differs from the manifest', async () => {
    const value = fixture();
    try {
        exchangeGenerations(validateCandidate(value.options), { exchange: swap });
        writeFileSync(path.join(value.projectRoot, 'node_modules', 'dependency.txt'), 'tampered');
        await assert.rejects(verifyBootstrappedRuntime(value.options), /nodeModules tree is absent|Runtime nodeModules identity mismatch/);
    } finally { cleanup(value); }
});
