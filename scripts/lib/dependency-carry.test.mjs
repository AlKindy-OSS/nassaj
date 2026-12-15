/**
 * ADR-257 §1 (S8): the carry conditions, each refused by its own bounded
 * reason; every doubt is "not carried", which is today's full path.
 */
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
    CARRIED_KEYS, CARRY_CAPABILITY, CARRY_MAX_AGE_MS, CARRY_MAX_COUNT, planDependencyCarry, proveCarriedAtBoot, proveCarriedByHash,
    proveCarriedByStat, restateCarriedRecord, statProofsEnabled,
} from './dependency-carry.mjs';
import { LIVE_GENERATIONS_SCHEMA, RECORD_KEYS } from './live-generation-record.mjs';
import {
    STAT_RECORD_FIELDS, TREE_STAT_SCHEMA, hashTree, readBootId, statTree,
} from './source-update-tree-identity.mjs';

const BOOT = readBootId();
const KEY = Object.freeze({ schema: 'nassaj-dependency-key/v1', sha256: 'a'.repeat(64) });
const NOW = 1_800_000_000_000;

/** A live node_modules with its exchanged record, and a candidate server that declares carry. */
function fixture(t, { capabilities = [CARRY_CAPABILITY], recordKey = KEY, carriedCount = 0, originAtMs = NOW - 1_000 } = {}) {
    const root = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'nassaj-dependency-carry-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const live = path.join(root, 'node_modules');
    mkdirSync(path.join(live, 'pkg'), { recursive: true });
    writeFileSync(path.join(live, 'pkg', 'index.js'), 'module.exports = 1;\n');
    const server = path.join(root, 'candidate-server');
    mkdirSync(server);
    writeFileSync(path.join(server, 'BUILD_PROVENANCE.json'), JSON.stringify({ artifact: 'server', updateCapabilities: capabilities }));
    const content = hashTree(live);
    const fingerprint = statTree(live);
    const directory = lstatSync(live, { bigint: true });
    const record = { schema: 'nassaj-live-generations/v1', bootId: BOOT, nodeModules: {
        carried: false, carriedCount, originTransactionId: 'update-origin-1', originAtMs, sha256: content.sha256,
        files: content.files, dev: String(directory.dev), ino: String(directory.ino),
        fingerprint: { schema: fingerprint.schema, sha256: fingerprint.sha256, entries: fingerprint.entries },
        dependencyKey: recordKey,
    } };
    const input = { env: {}, updateMode: 'release', manifest: { txId: 'update-next-1', dependencyKey: { ...KEY } },
        candidateServer: server, liveRecord: { jobId: 'job-origin', record }, liveNodeModules: live, bootId: BOOT, nowMs: NOW };
    return { root, live, server, record, input };
}

test('S8: all seven conditions hold → carry, with the plan the receipt keeps', (t) => {
    const { input, record } = fixture(t);
    const plan = planDependencyCarry(input);
    assert.equal(plan.carry, true);
    assert.deepEqual(plan.carried, {
        originTransactionId: 'update-origin-1', sha256: record.nodeModules.sha256, files: record.nodeModules.files,
        dev: record.nodeModules.dev, ino: record.nodeModules.ino,
        fingerprintSha256: record.nodeModules.fingerprint.sha256, bootId: BOOT,
    });
});

test('S8 condition 1: NASSAJ_UPDATE_STAT_PROOFS=0 is the emergency switch; any other value leaves it on', (t) => {
    const { input } = fixture(t);
    assert.deepEqual(planDependencyCarry({ ...input, env: { NASSAJ_UPDATE_STAT_PROOFS: '0' } }), { carry: false, reason: 'disabled' });
    assert.equal(statProofsEnabled({}), true);
    assert.equal(statProofsEnabled({ NASSAJ_UPDATE_STAT_PROOFS: '1' }), true);
    assert.equal(statProofsEnabled({ NASSAJ_UPDATE_STAT_PROOFS: '0' }), false);
});

test('S8 condition 2: local-main never carries; a localSource manifest never carries, null included', (t) => {
    const { input } = fixture(t);
    assert.equal(planDependencyCarry({ ...input, updateMode: 'local-main' }).reason, 'local_main');
    assert.equal(planDependencyCarry({ ...input, updateMode: undefined }).reason, 'local_main');
    for (const localSource of [{ schema: 'nassaj-local-source-recovery/v1' }, null, undefined]) {
        const manifest = { ...input.manifest, localSource };
        assert.equal(planDependencyCarry({ ...input, manifest }).reason, 'local_source', `localSource=${localSource}`);
    }
});

test('S8 condition 3: no record, a record of another boot, an unreadable boot id, or a null key → exchange', (t) => {
    const { input, record } = fixture(t);
    assert.equal(planDependencyCarry({ ...input, liveRecord: null }).reason, 'no_record');
    assert.equal(planDependencyCarry({ ...input, bootId: null }).reason, 'boot_id_unreadable');
    const otherBoot = { jobId: 'job-origin', record: { ...record, bootId: 'another-boot' } };
    assert.equal(planDependencyCarry({ ...input, liveRecord: otherBoot }).reason, 'record_other_boot');
    const nullKey = fixture(t, { recordKey: null });
    assert.equal(planDependencyCarry(nullKey.input).reason, 'record_key_null');
});

test('S8 condition 4: the live path must name the recorded directory object', (t) => {
    const { input, live } = fixture(t);
    renameSync(live, `${live}.old`);
    mkdirSync(live);
    assert.equal(planDependencyCarry(input).reason, 'directory_moved');
});

test('S8 condition 5: the candidate key must equal the record key, schema and digest', (t) => {
    const { input } = fixture(t);
    const other = { ...input.manifest, dependencyKey: { ...KEY, sha256: 'b'.repeat(64) } };
    assert.equal(planDependencyCarry({ ...input, manifest: other }).reason, 'key_mismatch');
    const schema = { ...input.manifest, dependencyKey: { ...KEY, schema: 'nassaj-dependency-key/v2' } };
    assert.equal(planDependencyCarry({ ...input, manifest: schema }).reason, 'key_absent');
    for (const dependencyKey of [null, undefined, { ...KEY, extra: 1 }]) {
        assert.equal(planDependencyCarry({ ...input, manifest: { txId: 'x', dependencyKey } }).reason, 'key_absent');
    }
});

test('S8 condition 6: a candidate server that does not declare dependency-carry/v1 → exchange (release kill path)', (t) => {
    for (const capabilities of [[], ['dependency-carry/v2'], 'dependency-carry/v1', null]) {
        const { input } = fixture(t, { capabilities });
        assert.equal(planDependencyCarry(input).reason, 'capability_absent', JSON.stringify(capabilities));
    }
    const { input, server } = fixture(t);
    rmSync(path.join(server, 'BUILD_PROVENANCE.json'));
    assert.equal(planDependencyCarry(input).reason, 'capability_absent');
});

test('S8 condition 7: any write into the live tree since its record → exchange; advisory skips the walk', (t) => {
    const { input, live } = fixture(t);
    writeFileSync(path.join(live, 'pkg', 'stray.js'), 'x');
    assert.equal(planDependencyCarry(input).reason, 'fingerprint_changed');
    assert.equal(planDependencyCarry({ ...input, statWalk: false }).carry, true, 'adoption: conditions 1–6 only');
});

test('S8 carry-age cap: at 10 carried releases or 30 days, whichever first, the next update exchanges', (t) => {
    assert.equal(CARRY_MAX_COUNT, 10);
    assert.equal(CARRY_MAX_AGE_MS, 30 * 24 * 60 * 60 * 1000);
    assert.equal(planDependencyCarry(fixture(t, { carriedCount: 9 }).input).carry, true);
    assert.equal(planDependencyCarry(fixture(t, { carriedCount: 10 }).input).reason, 'carry_age_count');
    assert.equal(planDependencyCarry(fixture(t, { originAtMs: NOW - CARRY_MAX_AGE_MS + 1 }).input).carry, true);
    assert.equal(planDependencyCarry(fixture(t, { originAtMs: NOW - CARRY_MAX_AGE_MS }).input).reason, 'carry_age_days');
    assert.equal(planDependencyCarry(fixture(t, { originAtMs: NOW + 60_000 }).input).reason, 'carry_age_days', 'a future origin is a doubt');
});

test('S8: a failure while checking is a refusal, never a throw', (t) => {
    const { input } = fixture(t);
    const plan = planDependencyCarry({ ...input, statTreeFn: () => { throw new Error('EIO'); } });
    assert.deepEqual(plan, { carry: false, reason: 'carry_check_failed' });
});

test('S8 stat proof (before the handoff, after boot same boot): passes unchanged, refuses a write by name', async (t) => {
    const { input, live } = fixture(t);
    const { carried } = planDependencyCarry(input);
    const proof = { carried, liveRecord: input.liveRecord, manifest: input.manifest, liveNodeModules: live, bootId: BOOT };
    assert.deepEqual(proveCarriedByStat(proof), { sha256: carried.sha256, files: carried.files });
    assert.throws(() => proveCarriedByStat({ ...proof, liveRecord: null }), /dependency_carry_changed/);
    assert.throws(() => proveCarriedByStat({ ...proof, manifest: { dependencyKey: null } }), /dependency_carry_changed/);
    const otherOrigin = { ...carried, originTransactionId: 'update-other' };
    assert.throws(() => proveCarriedByStat({ ...proof, carried: otherOrigin }), /dependency_carry_changed/);
    await sleep(25); // past the coarse file clock tick (the racy rule guards this in production)
    writeFileSync(path.join(live, 'pkg', 'index.js'), 'module.exports = 2;\n');
    assert.throws(() => proveCarriedByStat(proof), (error) => error.code === 'dependency_carry_changed');
});

test('S8 full-hash proof (recovery, another boot, stat proofs off): content decides, metadata does not', (t) => {
    const { input, live } = fixture(t);
    const { carried } = planDependencyCarry(input);
    writeFileSync(path.join(live, 'pkg', 'index.js'), 'module.exports = 1;\n'); // same bytes, new times
    assert.deepEqual(proveCarriedByHash({ carried, liveNodeModules: live }), { sha256: carried.sha256, files: carried.files });
    writeFileSync(path.join(live, 'pkg', 'index.js'), 'module.exports = 3;\n');
    assert.throws(() => proveCarriedByHash({ carried, liveNodeModules: live }), /dependency_carry_changed/);
});

test('S8 boot: same boot proves by stat; another boot, no boot id, or switch off hashes in full', (t) => {
    const { input, live } = fixture(t);
    const { carried } = planDependencyCarry(input);
    const base = { carried, liveRecord: input.liveRecord, manifest: input.manifest, liveNodeModules: live, env: {} };
    const calls = [];
    const hashTreeFn = (directory) => { calls.push('hash'); return hashTree(directory); };
    assert.equal(proveCarriedAtBoot({ ...base, bootId: BOOT, hashTreeFn }).proof, 'stat');
    assert.deepEqual(calls, []);
    assert.equal(proveCarriedAtBoot({ ...base, bootId: 'rebooted', hashTreeFn }).proof, 'hash');
    assert.equal(proveCarriedAtBoot({ ...base, bootId: null, hashTreeFn }).proof, 'hash');
    assert.equal(proveCarriedAtBoot({ ...base, bootId: BOOT, env: { NASSAJ_UPDATE_STAT_PROOFS: '0' }, hashTreeFn }).proof, 'hash');
    assert.equal(calls.length, 3);
    // Same boot, a parsed record that disagrees: never a fallback, startup aborts (MANUAL).
    const disagreeing = { ...input.liveRecord, record: { ...input.liveRecord.record,
        nodeModules: { ...input.liveRecord.record.nodeModules, originTransactionId: 'update-other' } } };
    assert.throws(() => proveCarriedAtBoot({ ...base, bootId: BOOT, liveRecord: disagreeing, hashTreeFn }),
        /dependency_carry_changed/);
    assert.equal(calls.length, 3);
});

test('S8 boot, same boot, record absent or unparseable (SQLite unreadable): the full hash decides', (t) => {
    const { input, live } = fixture(t);
    const { carried } = planDependencyCarry(input);
    const base = { carried, liveRecord: null, manifest: input.manifest, liveNodeModules: live, env: {}, bootId: BOOT };
    let hashed = 0;
    const hashTreeFn = (directory) => { hashed += 1; return hashTree(directory); };
    assert.deepEqual(proveCarriedAtBoot({ ...base, hashTreeFn }),
        { identity: { sha256: carried.sha256, files: carried.files }, proof: 'hash' });
    assert.equal(hashed, 1);
    writeFileSync(path.join(live, 'pkg', 'index.js'), 'module.exports = 4;\n');
    assert.throws(() => proveCarriedAtBoot({ ...base, hashTreeFn }), /dependency_carry_changed/);
    assert.equal(hashed, 2);
});

test('S8 D3: a carried activation restates the record with carried=true and carriedCount + 1, nothing else', (t) => {
    const { record } = fixture(t, { carriedCount: 4 });
    const restated = restateCarriedRecord(record);
    assert.deepEqual(restated, { ...record, nodeModules: { ...record.nodeModules, carried: true, carriedCount: 5 } });
    assert.equal(record.nodeModules.carriedCount, 4, 'the input is not mutated');
});

/**
 * M1: the wire format a carry is proven against, pinned per capability. A
 * candidate that declares a capability is trusted to read the record, the stat
 * fingerprint and the carried plan exactly as they are; any change to them must
 * come with a new capability, or an old candidate would carry over a shape it
 * does not understand.
 */
const PINNED_CARRY_FORMATS = Object.freeze({
    'dependency-carry/v1': '89435f103619e180c7f3613e96e18de7eefbb00822b9ff395ee15441356d9517',
});

test('S8 guard: the carry wire format is pinned to CARRY_CAPABILITY', () => {
    const format = { LIVE_GENERATIONS_SCHEMA, RECORD_KEYS, TREE_STAT_SCHEMA, STAT_RECORD_FIELDS, CARRIED_KEYS };
    const digest = createHash('sha256').update(JSON.stringify(format)).digest('hex');
    assert.equal(PINNED_CARRY_FORMATS[CARRY_CAPABILITY], digest, 'The carry wire format changed (live-generation '
        + 'record, stat fingerprint or carried plan). Bump CARRY_CAPABILITY in scripts/lib/dependency-carry.mjs '
        + 'deliberately, then pin the new digest under the new capability here; never re-pin the old one.');
});
