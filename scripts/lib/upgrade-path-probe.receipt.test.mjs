// upgrade-path-probe.receipt.test.mjs — ADR-252 M3: the probe's `activate` and
// `boot` roles, run for real (child process, `node --import tsx`) against THIS
// checkout as the tree under test and a small sealed candidate on a git node.
//
// The old-activator receipts are written here exactly as the pre-ADR-252
// activator writes them (no seeded digests, no stage marks): `exchanged` from
// v2.3.3.16 (main 3971b60d1) and `server_exchanged` from activators before
// T-1551. The real previous release tree is exercised by the upgrade-path gate.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSandbox, runProbe } from './upgrade-path-gate.mjs';
import { exchangeGenerations, validateCandidate } from './source-update-activation.mjs';
import { hashTree } from './source-update-tree-identity.mjs';

const TREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMPBASE = process.env.TMPDIR || '/var/tmp';
const TX = 'update-receipt-shape-0001';
const VERSION = '1.0.0.2';

/** One generation directory with a payload file and, for builds, a provenance stamp. */
function generation(directory, content, provenance = null) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'payload.txt'), content);
    if (provenance) writeFileSync(path.join(directory, 'BUILD_PROVENANCE.json'), `${JSON.stringify(provenance)}\n`);
}

/** A git node with live generations at the previous build and a sealed candidate for VERSION. */
function sealedNode(t) {
    const base = mkdtempSync(path.join(TMPBASE, 'upgrade-receipt-probe-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const node = path.join(base, 'node');
    const git = (...args) => execFileSync('git', args, { cwd: node, encoding: 'utf8' }).trim();
    mkdirSync(node);
    git('init', '-q', '-b', 'main');
    writeFileSync(path.join(node, '.gitignore'), 'dist/\ndist-server/\nnode_modules/\n');
    git('add', '.gitignore');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'previous');
    const commit = git('rev-parse', 'HEAD');
    const candidateRoot = path.join(node, '.git', 'nassaj-source-update', 'candidates', TX);
    const ids = { client: 'b'.repeat(64), server: 'c'.repeat(64) };
    generation(path.join(candidateRoot, 'client'), 'new', { commit, version: VERSION, buildId: ids.client });
    generation(path.join(candidateRoot, 'server'), 'new', { commit, version: VERSION, buildId: ids.server });
    generation(path.join(candidateRoot, 'node_modules'), 'new');
    generation(path.join(node, 'dist'), 'old', { commit, version: '1.0.0.1', buildId: 'e'.repeat(64) });
    generation(path.join(node, 'dist-server'), 'old', { commit, version: '1.0.0.1', buildId: 'f'.repeat(64) });
    generation(path.join(node, 'node_modules'), 'old');
    return { base, node, commit, candidateRoot, ...sealManifest(candidateRoot, commit, ids) };
}

/** Write the candidate manifest and the activation action as the updater does. */
function sealManifest(candidateRoot, commit, ids) {
    const trees = Object.fromEntries([['client', 'client'], ['server', 'server'], ['nodeModules', 'node_modules']]
        .map(([name, directory]) => [name, hashTree(path.join(candidateRoot, directory))]));
    const manifest = { schemaVersion: 1, txId: TX, releaseCommit: commit, version: VERSION,
        clientBuildId: ids.client, serverBuildId: ids.server,
        sourceProvenance: { kind: 'git-worktree', commit, clean: true },
        artifacts: { client: { commit, buildId: ids.client }, server: { commit, buildId: ids.server },
            nodeModules: { commit } }, trees };
    const manifestPath = path.join(candidateRoot, 'candidate-manifest.json');
    const bytes = `${JSON.stringify(manifest)}\n`;
    writeFileSync(manifestPath, bytes, { mode: 0o600 });
    const manifestSha256 = createHash('sha256').update(bytes).digest('hex');
    const action = { schema: 'nassaj-source-update-activation/v1', transactionId: TX, originalHead: commit,
        targetCommit: commit, version: VERSION, manifestPath, manifestSha256, expectedServerBuildId: ids.server };
    writeFileSync(path.join(candidateRoot, 'activation-action.json'), `${JSON.stringify(action)}\n`, { mode: 0o600 });
    return { manifest, manifestPath, manifestSha256 };
}

/** The pre-ADR-252 activator's exchange: no seeded digests, no proof fields, no stage marks. */
function oldActivatorExchange(value, names) {
    const validation = validateCandidate({ projectRoot: value.node, candidateRoot: value.candidateRoot,
        transactionId: TX, releaseCommit: value.commit, version: VERSION, manifestPath: value.manifestPath,
        manifestSha256: value.manifestSha256 });
    exchangeGenerations(validation, { names });
    return JSON.parse(readFileSync(path.join(value.candidateRoot, 'activation-receipt.json'), 'utf8'));
}

/** Run one probe role of this checkout against the node. */
function probe(t, value, role, extra = {}) {
    const sandbox = createSandbox(path.join(value.base, `work-${role}-${Date.now()}`));
    return runProbe({ sandbox, tree: TREE, database: path.join(sandbox, 'db.sqlite'), label: role,
        spec: { role, nodeRoot: value.node, transactionId: TX, expectedCommit: value.commit, ...extra } });
}

/** The live trees as hashed now. */
function liveTrees(node) {
    return { client: hashTree(path.join(node, 'dist')), server: hashTree(path.join(node, 'dist-server')),
        nodeModules: hashTree(path.join(node, 'node_modules')) };
}

test('M3 old -> new: a server_exchanged receipt boots with a full-hash client exchange, then rolls back', (t) => {
    const value = sealedNode(t);
    const before = liveTrees(value.node);
    const old = oldActivatorExchange(value, ['nodeModules', 'server']);
    assert.equal(old.state, 'server_exchanged');
    const result = probe(t, value, 'boot', { proveFullHash: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.fullHash, 'refused_before_rename');
    assert.equal(result.receiptBefore.state, 'server_exchanged');
    assert.equal(result.receiptAfterBoot.state, 'exchanged');
    assert.equal(result.receiptAfterBoot.schemaVersion, 1);
    assert.equal(result.receiptAfterRollback.state, 'rolled_back');
    assert.deepEqual(liveTrees(value.node), before, 'the rollback restored every previous tree');
});

test('M3 old -> new: an exchanged receipt of the pre-ADR-252 activator boots with no exchange and rolls back', (t) => {
    const value = sealedNode(t);
    const before = liveTrees(value.node);
    const old = oldActivatorExchange(value, ['nodeModules', 'server', 'client']);
    assert.equal(old.state, 'exchanged');
    assert.equal(Object.hasOwn(old, 'stageTimings'), false);
    const result = probe(t, value, 'boot', { proveFullHash: false });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.receiptAfterBoot.state, 'exchanged');
    assert.equal(result.receiptAfterRollback.state, 'rolled_back');
    assert.deepEqual(liveTrees(value.node), before);
});

test('M3 new -> new: the new activator\'s receipt is additive, boots and rolls back', (t) => {
    const value = sealedNode(t);
    const before = liveTrees(value.node);
    const activated = probe(t, value, 'activate', { names: ['nodeModules', 'server', 'client'] });
    assert.equal(activated.ok, true, JSON.stringify(activated));
    assert.equal(activated.receipt.state, 'exchanged');
    assert.equal(activated.receipt.schemaVersion, 1);
    for (const key of ['previous', 'schemaVersion', 'state', 'steps', 'txId', 'updatedAt']) {
        assert.ok(activated.receipt.keys.includes(key), key);
    }
    assert.deepEqual(liveTrees(value.node), value.manifest.trees);
    const booted = probe(t, value, 'boot', { proveFullHash: false });
    assert.equal(booted.ok, true, JSON.stringify(booted));
    assert.equal(booted.receiptAfterRollback.state, 'rolled_back');
    assert.deepEqual(liveTrees(value.node), before);
});

test('M3: asking for the full-hash proof on an already exchanged receipt fails closed', (t) => {
    const value = sealedNode(t);
    oldActivatorExchange(value, ['nodeModules', 'server', 'client']);
    const result = probe(t, value, 'boot', { proveFullHash: true });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'upgrade_gate_full_hash_not_applicable');
});

/** The live node_modules directory object, which a carry never moves. */
function nodeModulesObject(node) {
    const metadata = lstatSync(path.join(node, 'node_modules'), { bigint: true });
    return `${metadata.dev}:${metadata.ino}`;
}

test('ADR-257 S10 new -> new carried: only server and client are exchanged; the boot proves the carried tree and rolls back', (t) => {
    const value = sealedNode(t);
    const before = liveTrees(value.node);
    const object = nodeModulesObject(value.node);
    const activated = probe(t, value, 'activate', { names: ['server', 'client'], carry: true });
    assert.equal(activated.ok, true, JSON.stringify(activated));
    assert.equal(activated.receipt.state, 'exchanged');
    assert.ok(activated.receipt.keys.includes('carried'), 'the plan is in the receipt');
    assert.deepEqual(activated.receipt.steps, { nodeModules: null, server: 'exchanged', client: 'exchanged' });
    assert.deepEqual(liveTrees(value.node), { ...value.manifest.trees, nodeModules: before.nodeModules },
        'server and client are the target; node_modules is the previous tree');
    assert.equal(nodeModulesObject(value.node), object, 'node_modules never moved');
    const booted = probe(t, value, 'boot', { proveFullHash: false });
    assert.equal(booted.ok, true, JSON.stringify(booted));
    assert.equal(booted.carried, true);
    assert.equal(booted.receiptAfterBoot.state, 'exchanged');
    assert.equal(booted.receiptAfterRollback.state, 'rolled_back');
    assert.deepEqual(liveTrees(value.node), before);
    assert.equal(nodeModulesObject(value.node), object);
});

test('ADR-257 S10: a carried tree changed after the activation fails the boot closed', (t) => {
    const value = sealedNode(t);
    const activated = probe(t, value, 'activate', { names: ['server', 'client'], carry: true });
    assert.equal(activated.ok, true, JSON.stringify(activated));
    writeFileSync(path.join(value.node, 'node_modules', 'payload.txt'), 'edited');
    const booted = probe(t, value, 'boot', { proveFullHash: false });
    assert.equal(booted.ok, false);
    assert.equal(booted.code, 'dependency_carry_changed');
});

test('ADR-257 S10: an old receipt read by the new boot reports no carry', (t) => {
    const value = sealedNode(t);
    oldActivatorExchange(value, ['nodeModules', 'server', 'client']);
    const booted = probe(t, value, 'boot', { proveFullHash: false });
    assert.equal(booted.ok, true, JSON.stringify(booted));
    assert.equal(booted.carried, false);
});
