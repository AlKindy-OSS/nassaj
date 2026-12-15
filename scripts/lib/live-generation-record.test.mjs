/**
 * ADR-257 S5 (D2, D3): the live-generation record — what `node_modules` the
 * running process stands on, bound to the kernel boot. Built, written and read;
 * nothing decides on it yet (S8), so every refusal here only means "no record".
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
    LIVE_GENERATIONS_SCHEMA, appendLiveGenerationRecord, captureLiveGenerationRecord, parseLiveGenerationRecord,
    probeCtimeResolution, readLiveGenerationRecord, recordLiveGeneration,
} from './live-generation-record.mjs';
import { hashTree, readBootId } from './source-update-tree-identity.mjs';

const BOOT = readBootId();
const OTHER_BOOT = '00000000-0000-4000-8000-000000000000';
const SHA = (seed) => crypto.createHash('sha256').update(String(seed)).digest('hex');
const ORIGIN_TX = 'update-tx-origin-0001';

/** A tree and its one-pass hash, as the post-boot check takes it. */
async function hashedTree() {
    const parent = mkdtempSync(path.join(os.tmpdir(), 'nassaj-live-generation-'));
    const root = path.join(parent, 'node_modules');
    mkdirSync(path.join(root, 'pkg'), { recursive: true });
    writeFileSync(path.join(root, 'pkg', 'index.js'), 'module.exports = 1;\n');
    const control = path.join(parent, 'control');
    mkdirSync(control);
    await sleep(30);
    const metadata = lstatSync(root, { bigint: true });
    const pass = { ...hashTree(root, { withStat: true }), dev: metadata.dev, ino: metadata.ino, startedAtMs: Date.now() };
    return { parent, root, control, pass, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
}

/** The pass as if it had started `ms` later, so the racy rule sees settled change times. */
const settled = (pass, ms = 2_500) => ({ ...pass, startedAtMs: pass.startedAtMs + ms });
const probeOk = async () => ({ ok: true, ctimesNs: [] });

function captureOptions(tree, overrides = {}) {
    return { directory: tree.root, pass: settled(tree.pass), origin: { transactionId: ORIGIN_TX },
        manifest: {}, controlRoot: tree.control, probe: probeOk, ...overrides };
}

test('ADR-257 S5: a settled pass of this boot gives a record of the D3 shape', async () => {
    const tree = await hashedTree();
    try {
        const { record, refused } = await captureLiveGenerationRecord(captureOptions(tree));
        assert.equal(refused, undefined);
        assert.equal(record.schema, LIVE_GENERATIONS_SCHEMA);
        assert.equal(record.bootId, BOOT);
        const nodeModules = record.nodeModules;
        assert.deepEqual(Object.keys(nodeModules).sort(), ['carried', 'carriedCount', 'dependencyKey', 'dev', 'files',
            'fingerprint', 'ino', 'originAtMs', 'originTransactionId', 'sha256'].sort());
        assert.equal(nodeModules.carried, false);
        assert.equal(nodeModules.carriedCount, 0);
        assert.equal(nodeModules.originTransactionId, ORIGIN_TX);
        assert.equal(nodeModules.sha256, tree.pass.sha256);
        assert.equal(nodeModules.files, tree.pass.files);
        assert.equal(nodeModules.dev, String(tree.pass.dev));
        assert.equal(nodeModules.ino, String(tree.pass.ino));
        assert.deepEqual(nodeModules.fingerprint, {
            schema: tree.pass.fingerprint.schema, sha256: tree.pass.fingerprint.sha256, entries: tree.pass.fingerprint.entries,
        });
        assert.equal(nodeModules.dependencyKey, null, 'no builder-sealed key (S7) → null');
        assert.deepEqual(parseLiveGenerationRecord(JSON.parse(JSON.stringify(record))), record);
    } finally { tree.cleanup(); }
});

test('ADR-257 S5: the dependency key is the one sealed in the origin manifest, and only a well-formed one', async () => {
    const tree = await hashedTree();
    try {
        const key = { schema: 'nassaj-dependency-key/v1', sha256: SHA('key') };
        const sealed = await captureLiveGenerationRecord(captureOptions(tree, { manifest: { dependencyKey: key } }));
        assert.deepEqual(sealed.record.nodeModules.dependencyKey, key);
        const malformed = await captureLiveGenerationRecord(captureOptions(tree, {
            manifest: { dependencyKey: { schema: 'nassaj-dependency-key/v1', sha256: 'short' } } }));
        assert.equal(malformed.record.nodeModules.dependencyKey, null);
    } finally { tree.cleanup(); }
});

test('ADR-257 S5 (racy rule): a fresh tree is refused', async () => {
    const tree = await hashedTree();
    try {
        const fresh = await captureLiveGenerationRecord(captureOptions(tree, { pass: tree.pass }));
        assert.deepEqual(fresh, { refused: 'fingerprint_racy' });
    } finally { tree.cleanup(); }
});

test('ADR-257 S5 (H2): a pass of another boot, or an unreadable boot id, gives no record', async () => {
    const tree = await hashedTree();
    try {
        const otherBoot = path.join(tree.parent, 'other-boot-id');
        writeFileSync(otherBoot, `${OTHER_BOOT}\n`);
        assert.deepEqual(await captureLiveGenerationRecord(captureOptions(tree, { bootIdFile: otherBoot })),
            { refused: 'fingerprint_other_boot' });
        assert.deepEqual(await captureLiveGenerationRecord(captureOptions(tree, {
            bootIdFile: path.join(tree.parent, 'missing') })), { refused: 'boot_id_unreadable' });
    } finally { tree.cleanup(); }
});

test('ADR-257 S5: a second stat walk that differs, or a moved directory, gives no record', async () => {
    const tree = await hashedTree();
    try {
        writeFileSync(path.join(tree.root, 'pkg', 'later.js'), 'written after the pass');
        assert.deepEqual(await captureLiveGenerationRecord(captureOptions(tree)), { refused: 'fingerprint_changed' });
        const moved = { ...settled(tree.pass), ino: tree.pass.ino + 1n };
        assert.deepEqual(await captureLiveGenerationRecord(captureOptions(tree, { pass: moved })), { refused: 'directory_moved' });
    } finally { tree.cleanup(); }
});

test('ADR-257 S5 (L1): a node whose change times are not proven fine records nothing', async () => {
    const tree = await hashedTree();
    try {
        const coarse = async () => ({ ok: false, code: 'ctime_coarse', ctimesNs: [] });
        assert.deepEqual(await captureLiveGenerationRecord(captureOptions(tree, { probe: coarse })),
            { refused: 'ctime_coarse' });
    } finally { tree.cleanup(); }
});

/** A probe lstat that answers from a fixed list of change times. */
function fakeCtimes(values) {
    let index = 0;
    return () => ({ ctimeNs: BigInt(values[Math.min(index++, values.length - 1)]) });
}

test('ADR-257 S5 (L1): the probe refuses coarse and static change times and accepts distinct nanoseconds', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nassaj-ctime-probe-'));
    try {
        const second = 1_765_000_000_000_000_000n;
        const coarse = await probeCtimeResolution(dir, { lstat: fakeCtimes([second, second + 1_000_000_000n, second + 2_000_000_000n]) });
        assert.equal(coarse.ok, false);
        assert.equal(coarse.code, 'ctime_coarse');
        const frozen = await probeCtimeResolution(dir, { lstat: fakeCtimes([second + 5n, second + 5n, second + 5n]) });
        assert.equal(frozen.ok, false);
        assert.equal(frozen.code, 'ctime_static');
        const fine = await probeCtimeResolution(dir, { lstat: fakeCtimes([second + 11n, second + 20_000_013n, second + 40_000_017n]) });
        assert.equal(fine.ok, true);
        assert.equal(fine.ctimesNs.length, 3, 'three writes');
        const real = await probeCtimeResolution(dir);
        assert.equal(real.ok, true, `this host's filesystem gives nanosecond change times (${real.code})`);
        assert.deepEqual(real.ctimesNs.length, 3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ADR-257 S5: the probe reports an unwritable directory as unproven, never throws', async () => {
    const probe = await probeCtimeResolution(path.join(os.tmpdir(), 'nassaj-no-such-probe-dir', 'x'));
    assert.deepEqual({ ok: probe.ok, code: probe.code }, { ok: false, code: 'ctime_probe_failed' });
});

// --- reader -----------------------------------------------------------------

function validRecord(overrides = {}) {
    return {
        schema: LIVE_GENERATIONS_SCHEMA, bootId: BOOT,
        nodeModules: {
            carried: false, carriedCount: 0, originTransactionId: ORIGIN_TX, originAtMs: 1_765_000_000_000,
            sha256: SHA('tree'), files: 12, dev: '2049', ino: '123456',
            fingerprint: { schema: 'nassaj-tree-stat/v1', sha256: SHA('stat'), entries: 15 },
            dependencyKey: null, ...overrides,
        },
    };
}

function receipt(jobId, sequence, facts, { phase = 'activated', kind = 'done', tamper = false } = {}) {
    const factsJson = typeof facts === 'string' ? facts : JSON.stringify(facts);
    return { job_id: jobId, sequence, phase, kind, facts_json: factsJson, facts_sha256: tamper ? SHA('other') : SHA(factsJson) };
}

/** Fake repository: jobs in creation order, receipts per job. */
function fakeJobs(jobs, receipts) {
    return {
        listCandidateRetentionReferences: () => jobs.map((job, index) => ({ rowOrder: index + 1, transactionId: null, ...job })),
        listReceipts: (jobId) => receipts[jobId] || [],
    };
}

test('ADR-257 S5 (D3): the reader takes the record of the most recent activated job of this boot', () => {
    const record = validRecord();
    const jobs = fakeJobs([
        { id: 'job-1', state: 'activated', completedAt: '2026-12-15 08:00:00' },
        { id: 'job-2', state: 'activated', completedAt: '2026-12-15 09:00:00' },
        { id: 'job-3', state: 'failed', completedAt: '2026-12-15 10:00:00' },
    ], {
        'job-2': [receipt('job-2', 7, { downtimeMs: 10 }), receipt('job-2', 8, { liveGenerations: record })],
    });
    assert.deepEqual(readLiveGenerationRecord({ jobs, bootId: BOOT }), { jobId: 'job-2', record });
});

test('ADR-257 S5 (D3): an older job is never consulted', () => {
    const jobs = fakeJobs([
        { id: 'job-1', state: 'activated', completedAt: '2026-12-15 08:00:00' },
        { id: 'job-2', state: 'activated', completedAt: '2026-12-15 09:00:00' },
    ], { 'job-1': [receipt('job-1', 3, { liveGenerations: validRecord() })] });
    assert.equal(readLiveGenerationRecord({ jobs, bootId: BOOT }), null);
});

test('ADR-257 S5 (H2): a record of another boot id is unusable', () => {
    const jobs = fakeJobs([{ id: 'job-1', state: 'activated', completedAt: '2026-12-15 08:00:00' }],
        { 'job-1': [receipt('job-1', 3, { liveGenerations: validRecord() })] });
    assert.equal(readLiveGenerationRecord({ jobs, bootId: OTHER_BOOT }), null);
    assert.equal(readLiveGenerationRecord({ jobs, bootId: null }), null, 'an unreadable current boot id: no record');
});

test('ADR-257 S5: the reader ignores malformed facts', () => {
    const malformed = {
        'non-JSON facts': 'not json',
        'wrong schema': { liveGenerations: { ...validRecord(), schema: 'nassaj-live-generations/v0' } },
        'short digest': { liveGenerations: validRecord({ sha256: 'abc' }) },
        'negative count': { liveGenerations: validRecord({ carriedCount: -1 }) },
        'non-boolean carried': { liveGenerations: validRecord({ carried: 'yes' }) },
        'numeric inode': { liveGenerations: validRecord({ ino: 123456 }) },
        'fingerprint of another schema': { liveGenerations: validRecord({ fingerprint: { schema: 'x', sha256: SHA(1), entries: 1 } }) },
        'malformed key': { liveGenerations: validRecord({ dependencyKey: { schema: 'nassaj-dependency-key/v1' } }) },
        'extra field': { liveGenerations: validRecord({ surprise: true }) },
    };
    for (const [name, facts] of Object.entries(malformed)) {
        const jobs = fakeJobs([{ id: 'job-1', state: 'activated', completedAt: '2026-12-15 08:00:00' }],
            { 'job-1': [receipt('job-1', 3, facts)] });
        assert.equal(readLiveGenerationRecord({ jobs, bootId: BOOT }), null, name);
    }
    const tampered = fakeJobs([{ id: 'job-1', state: 'activated', completedAt: '2026-12-15 08:00:00' }],
        { 'job-1': [receipt('job-1', 3, { liveGenerations: validRecord() }, { tamper: true })] });
    assert.equal(readLiveGenerationRecord({ jobs: tampered, bootId: BOOT }), null, 'facts digest mismatch');
    const otherPhase = fakeJobs([{ id: 'job-1', state: 'activated', completedAt: '2026-12-15 08:00:00' }],
        { 'job-1': [receipt('job-1', 3, { liveGenerations: validRecord() }, { phase: 'runtime_verifying' })] });
    assert.equal(readLiveGenerationRecord({ jobs: otherPhase, bootId: BOOT }), null, 'only an activated/done receipt');
});

test('ADR-257 S5: a reader that cannot list jobs answers no record, never throws', () => {
    const broken = { listCandidateRetentionReferences: () => { throw new Error('db closed'); }, listReceipts: () => [] };
    assert.equal(readLiveGenerationRecord({ jobs: broken, bootId: BOOT }), null);
});

// --- writer -----------------------------------------------------------------

function recordingJobs() {
    const appended = [];
    return {
        appended,
        appendActivationReceipt(identity, phase, kind, facts) {
            appended.push({ identity, phase, kind, facts });
            const factsJson = JSON.stringify(facts);
            return { sequence: 9, workerFence: 2, factsJson, factsSha256: SHA(factsJson) };
        },
    };
}

const IDENTITY = { jobId: 'job-9', transactionId: ORIGIN_TX, activationIdentitySha256: 'a'.repeat(64) };

test('ADR-257 S5 (L4): the record is written on an activated/done receipt and mirrored', () => {
    const jobs = recordingJobs();
    const mirrored = [];
    const record = validRecord();
    appendLiveGenerationRecord({ jobs, identity: IDENTITY, record, mirror: (entry) => mirrored.push(entry) });
    assert.deepEqual(jobs.appended, [{ identity: IDENTITY, phase: 'activated', kind: 'done', facts: { liveGenerations: record } }]);
    assert.equal(mirrored.length, 1);
    assert.equal(mirrored[0].phase, 'activated');
    assert.equal(mirrored[0].kind, 'done');
    assert.equal(mirrored[0].sequence, 9);
    assert.equal(mirrored[0].factsJson, JSON.stringify({ liveGenerations: record }));
});

test('ADR-257 S5: recordLiveGeneration writes nothing on a refusal and never throws', async () => {
    const tree = await hashedTree();
    try {
        const jobs = recordingJobs();
        const logs = [];
        const logger = { info: (line) => logs.push(line), warn: (line) => logs.push(line) };
        const refused = await recordLiveGeneration({ ...captureOptions(tree, { pass: tree.pass }), jobs, identity: IDENTITY, logger });
        assert.equal(refused, null);
        assert.equal(jobs.appended.length, 0);
        assert.match(logs.join('\n'), /fingerprint_racy/);
        const failing = { appendActivationReceipt: () => { throw new Error('db closed'); } };
        assert.equal(await recordLiveGeneration({ ...captureOptions(tree), jobs: failing, identity: IDENTITY, logger }), null);
        const written = await recordLiveGeneration({ ...captureOptions(tree), jobs, identity: IDENTITY, logger });
        assert.equal(jobs.appended.length, 1);
        assert.deepEqual(jobs.appended[0].facts, { liveGenerations: written });
    } finally { tree.cleanup(); }
});
