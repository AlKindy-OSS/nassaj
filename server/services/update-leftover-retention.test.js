import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { pruneSourceUpdateCandidates } from './source-update-candidate-retention.js';
import {
    LEFTOVER_RETENTION_DEFAULTS, planUpdateLeftovers, resolveLeftoverSettings,
} from './update-leftover-retention.js';
import { createUpdateMaintenanceGate } from './update-maintenance-gate.js';

const DAY = 24 * 60 * 60 * 1000;
const silent = { info() {}, warn() {} };

function tempDir(t, prefix) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function age(target, ms) {
    const at = new Date(Date.now() - ms);
    fs.utimesSync(target, at, at);
}

function ageTree(root, ms) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) ageTree(full, ms);
        else if (!entry.isSymbolicLink()) age(full, ms);
    }
    age(root, ms);
}

/** A Nassaj tree as an old updater left it: package.json named nassaj plus some payload. */
function nassajTree(dir, { name = 'nassaj', nested = false, ageMs = 2 * DAY } = {}) {
    const home = nested ? path.join(dir, 'package') : dir;
    fs.mkdirSync(path.join(home, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(home, 'package.json'), JSON.stringify({ name }));
    fs.writeFileSync(path.join(home, 'node_modules', 'x', 'index.js'), 'x'.repeat(4096));
    ageTree(dir, ageMs);
    return dir;
}

function snapshot(root, tx, ageMs) {
    const dir = path.join(root, tx);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'pre-update.sqlite'), 'd'.repeat(1024), { mode: 0o600 });
    age(dir, ageMs);
    return dir;
}

const settings = (overrides = {}) => ({ ...resolveLeftoverSettings({}), ...overrides });

function legacyEnv(t) {
    const base = tempDir(t, 'nassaj-leftover-');
    const parent = path.join(base, 'home');
    const liveRoot = path.join(parent, 'nassaj');
    fs.mkdirSync(liveRoot, { recursive: true });
    return { base, parent, liveRoot };
}

async function plan(env, extra = {}) {
    return planUpdateLeftovers({
        parentDirs: [env.parent], liveRoot: env.liveRoot, protectedPaths: [], snapshotRoot: null,
        keepTransactions: new Set(), nowMs: Date.now(), settings: settings(), listBusyPaths: () => [], ...extra,
    });
}

test('B-1955: settings default to keep 5 / 14 days and clamp env values to sane bounds', () => {
    assert.equal(LEFTOVER_RETENTION_DEFAULTS.snapshotKeep, 5);
    assert.equal(LEFTOVER_RETENTION_DEFAULTS.snapshotMaxAgeDays, 14);
    const base = resolveLeftoverSettings({});
    assert.equal(base.enabled, true);
    assert.equal(base.snapshotMaxAgeMs, 14 * DAY);
    assert.equal(resolveLeftoverSettings({ NASSAJ_UPDATE_LEFTOVER_RETENTION: '0' }).enabled, false);
    assert.equal(resolveLeftoverSettings({ NASSAJ_UPDATE_DB_SNAPSHOT_KEEP: '0' }).snapshotKeep, 2);
    assert.equal(resolveLeftoverSettings({ NASSAJ_UPDATE_DB_SNAPSHOT_KEEP: '900' }).snapshotKeep, 50);
    assert.equal(resolveLeftoverSettings({ NASSAJ_UPDATE_DB_SNAPSHOT_KEEP: 'abc' }).snapshotKeep, 5);
    assert.equal(resolveLeftoverSettings({ NASSAJ_UPDATE_DB_SNAPSHOT_MAX_AGE_DAYS: '3' }).snapshotMaxAgeMs, 3 * DAY);
    assert.equal(resolveLeftoverSettings({ NASSAJ_UPDATE_DB_SNAPSHOT_MAX_AGE_DAYS: '-4' }).snapshotMaxAgeMs, 14 * DAY);
});

test('B-1955: the three legacy updater dirs are planned for removal; the dry run deletes nothing', async (t) => {
    const env = legacyEnv(t);
    for (const name of ['nassaj-build-2.3.1.2', 'nassaj-candidate-2.3.1.2', 'nassaj-1.41-staging']) {
        nassajTree(path.join(env.parent, name), { nested: name.startsWith('nassaj-candidate') });
    }
    const result = await plan(env);
    assert.deepEqual(result.legacy.map((entry) => entry.name).sort(),
        ['nassaj-1.41-staging', 'nassaj-build-2.3.1.2', 'nassaj-candidate-2.3.1.2']);
    assert.deepEqual(result.legacy.map((entry) => entry.kind).sort(), ['legacy_build', 'legacy_candidate', 'legacy_staging']);
    for (const entry of result.legacy) assert.ok(fs.existsSync(entry.path), 'dry run must not delete');
});

test('B-1955: live root, symlinks, non-matching names, unmarked, foreign, recent and busy dirs are all kept', async (t) => {
    const env = legacyEnv(t);
    const live = path.join(env.parent, 'nassaj-2.3.3-staging');
    nassajTree(live);
    nassajTree(path.join(env.parent, 'nassaj-build-latest'));
    nassajTree(path.join(env.parent, 'my-nassaj-build-2.3.1.2'));
    nassajTree(path.join(env.parent, 'nassaj-build-2.3.1.0'), { name: 'other-app' });
    fs.mkdirSync(path.join(env.parent, 'nassaj-build-2.3.1.1'));
    age(path.join(env.parent, 'nassaj-build-2.3.1.1'), 2 * DAY);
    nassajTree(path.join(env.parent, 'nassaj-build-2.3.2.0'), { ageMs: 60_000 });
    const busy = nassajTree(path.join(env.parent, 'nassaj-build-2.3.2.1'));
    const target = nassajTree(path.join(env.base, 'elsewhere'));
    fs.symlinkSync(target, path.join(env.parent, 'nassaj-build-2.3.1.4'));
    const outside = nassajTree(path.join(env.base, 'nassaj-build-2.3.1.5'));
    const result = await plan(env, { liveRoot: live, listBusyPaths: () => [path.join(busy, 'node_modules')] });
    assert.deepEqual(result.legacy, []);
    const reasons = Object.fromEntries(result.legacyKept.map((entry) => [entry.name, entry.reason]));
    assert.deepEqual(reasons, {
        'nassaj-2.3.3-staging': 'in_use',
        'nassaj-build-2.3.1.0': 'no_marker',
        'nassaj-build-2.3.1.1': 'no_marker',
        'nassaj-build-2.3.1.4': 'symlink',
        'nassaj-build-2.3.2.0': 'too_recent',
        'nassaj-build-2.3.2.1': 'in_use',
    });
    assert.ok(fs.existsSync(outside) && fs.existsSync(target));
});

test('B-1955: a legacy dir that contains the live root or a protected path is kept', async (t) => {
    const env = legacyEnv(t);
    const wrapper = nassajTree(path.join(env.parent, 'nassaj-build-2.3.1.6'));
    const result = await plan(env, { protectedPaths: [path.join(wrapper, 'control')] });
    assert.deepEqual(result.legacyKept, [{ kind: 'legacy_build', name: 'nassaj-build-2.3.1.6', reason: 'in_use' }]);
});

test('B-1955 qa1: a deep edit under an old top-level mtime keeps the tree', async (t) => {
    const env = legacyEnv(t);
    const dir = nassajTree(path.join(env.parent, 'nassaj-build-2.3.1.7'));
    const deep = path.join(dir, 'node_modules', 'x');
    fs.writeFileSync(path.join(deep, 'edited.js'), 'fresh');
    age(deep, 3 * DAY);
    age(path.join(dir, 'node_modules'), 3 * DAY);
    age(dir, 3 * DAY);
    const result = await plan(env);
    assert.deepEqual(result.legacyKept, [{ kind: 'legacy_build', name: 'nassaj-build-2.3.1.7', reason: 'too_recent' }]);
});

test('B-1955 qa1: a match that holds a .git dir or file (a checkout) is never removed', async (t) => {
    const env = legacyEnv(t);
    const top = nassajTree(path.join(env.parent, 'nassaj-build-2.3.1.8'));
    fs.mkdirSync(path.join(top, '.git'));
    age(top, 2 * DAY);
    const nested = nassajTree(path.join(env.parent, 'nassaj-candidate-2.3.1.8'), { nested: true });
    fs.writeFileSync(path.join(nested, 'package', '.git'), 'gitdir: /elsewhere\n');
    age(path.join(nested, 'package'), 2 * DAY);
    const result = await plan(env);
    assert.deepEqual(result.legacy, []);
    assert.deepEqual(result.legacyKept.map((entry) => entry.reason), ['git_checkout', 'git_checkout']);
});

test('B-1955: snapshots beyond keep-N and older than max age go; referenced, recent and symlinked ones stay', async (t) => {
    const env = legacyEnv(t);
    const root = path.join(env.base, 'nassaj-update-db-snapshots');
    fs.mkdirSync(root, { mode: 0o700 });
    for (let index = 0; index < 9; index += 1) snapshot(root, `update-old-${index}`, (30 + index) * DAY);
    snapshot(root, 'update-recent', 2 * DAY);
    snapshot(root, 'update-pinned', 90 * DAY);
    snapshot(root, 'update-last', 80 * DAY);
    fs.symlinkSync(snapshot(env.base, 'elsewhere-snap', 99 * DAY), path.join(root, 'update-link'));
    const result = await plan(env, { snapshotRoot: root, keepTransactions: new Set(['update-pinned', 'update-last']) });
    // Newest first: recent, old-0..old-3 are the five kept by count; old-4..old-8 go.
    assert.deepEqual(result.snapshots.map((entry) => entry.name).sort(),
        ['update-old-4', 'update-old-5', 'update-old-6', 'update-old-7', 'update-old-8']);
    assert.ok(fs.existsSync(path.join(root, 'update-old-8')), 'plan alone deletes nothing');
});

test('B-1955: the snapshot age floor keeps everything newer than max age even beyond keep-N', async (t) => {
    const env = legacyEnv(t);
    const root = path.join(env.base, 'snaps');
    fs.mkdirSync(root, { mode: 0o700 });
    for (let index = 0; index < 8; index += 1) snapshot(root, `update-${index}`, (index + 1) * DAY);
    assert.deepEqual((await plan(env, { snapshotRoot: root })).snapshots, []);
});

// ---- the full sweep: hooked into the post-activation candidate retention ----

function sweepFixture(t) {
    const base = tempDir(t, 'nassaj-leftover-sweep-');
    const parent = path.join(base, 'home');
    const root = path.join(parent, 'nassaj');
    fs.mkdirSync(root, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'a'], { cwd: root });
    const gate = createUpdateMaintenanceGate({ projectPath: root });
    const candidates = path.join(gate.paths.controlRoot, 'candidates');
    fs.mkdirSync(candidates, { recursive: true, mode: 0o700 });
    const snapshots = path.join(base, 'data', 'nassaj-update-db-snapshots');
    fs.mkdirSync(snapshots, { recursive: true, mode: 0o700 });
    return { base, parent, root, gate, candidates, snapshots };
}

const job = (transactionId, state, completedAt = null, rowOrder = 1) => ({ id: `job-${transactionId}`, state, transactionId, completedAt, rowOrder });

function candidateDir(env, tx) {
    const dir = path.join(env.candidates, tx);
    fs.mkdirSync(path.join(dir, 'server'), { recursive: true, mode: 0o700 });
    age(dir, 2 * DAY);
    return dir;
}

function sweep(env, jobs, leftovers = {}, extra = {}) {
    const records = [];
    const result = pruneSourceUpdateCandidates({
        createGate: () => env.gate, listJobReferences: () => jobs, logger: silent, env: {},
        leftovers: {
            parentDirs: [env.parent], snapshotRoot: env.snapshots, settings: settings({ snapshotKeep: 2 }),
            listBusyPaths: () => [], audit: (action, details) => records.push({ action, details }), ...leftovers,
        },
        ...extra,
    });
    return result.then((value) => ({ result: value, records }));
}

function sweepScene(env) {
    nassajTree(path.join(env.parent, 'nassaj-build-2.3.1.2'));
    nassajTree(path.join(env.parent, 'nassaj-1.41-staging'));
    const ages = { 'update-c': 40, 'update-b': 41, 'update-d': 42, 'update-a': 43, 'update-queued': 44, 'update-last': 45 };
    for (const [tx, days] of Object.entries(ages)) snapshot(env.snapshots, tx, days * DAY);
    for (const tx of ['update-pre-slot', 'update-last', 'update-queued', 'update-c']) candidateDir(env, tx);
    return [
        job('update-a', 'failed', '2026-10-01 10:00:00', 1), job('update-b', 'activated', '2026-10-02 10:00:00', 2),
        job('update-c', 'failed', '2026-10-03 10:00:00', 3), job('update-d', 'rolled_back', '2026-10-04 10:00:00', 4),
        job('update-queued', 'restart_queued', null, 5), job('update-last', 'activated', '2026-10-05 10:00:00', 6),
    ];
}

test('B-1955: after a verified activation the sweep removes legacy dirs and stale snapshots and keeps every protected one', async (t) => {
    const env = sweepFixture(t);
    const jobs = sweepScene(env);
    const { result, records } = await sweep(env, jobs);
    assert.equal(result.status, 'done');
    assert.equal(result.leftovers.status, 'done');
    assert.deepEqual(result.leftovers.legacyRemoved.sort(), ['nassaj-1.41-staging', 'nassaj-build-2.3.1.2']);
    assert.ok(result.leftovers.bytesFreed > 8192);
    assert.equal(fs.existsSync(path.join(env.parent, 'nassaj-build-2.3.1.2')), false);
    assert.equal(fs.existsSync(path.join(env.parent, 'nassaj')), true, 'live root stays');
    // keep 2 by count; queued (non-terminal) and last (rollback point) are pinned whatever their age.
    assert.deepEqual(fs.readdirSync(env.snapshots).sort(), ['update-b', 'update-c', 'update-last', 'update-queued']);
    assert.ok(fs.existsSync(path.join(env.candidates, 'update-pre-slot')), 'in-progress prestage stays');
    assert.ok(fs.existsSync(path.join(env.candidates, 'update-last')), 'rollback generation stays');
    assert.ok(fs.existsSync(path.join(env.candidates, 'update-queued')), 'job-referenced candidate stays');
    assert.equal(records.length, 1);
    assert.equal(records[0].action, 'update_leftovers_pruned');
    assert.equal(records[0].details.snapshotsRemoved, 2);
});

test('B-1955: the sweep dry run returns the plan and deletes nothing', async (t) => {
    const env = sweepFixture(t);
    const jobs = sweepScene(env);
    const { result } = await sweep(env, jobs, { dryRun: true });
    assert.equal(result.leftovers.status, 'dry_run');
    assert.deepEqual(result.leftovers.legacyPlanned.sort(), ['nassaj-1.41-staging', 'nassaj-build-2.3.1.2']);
    assert.deepEqual(result.leftovers.snapshotsPlanned.sort(), ['update-a', 'update-d']);
    assert.ok(fs.existsSync(path.join(env.parent, 'nassaj-build-2.3.1.2')));
    assert.equal(fs.readdirSync(env.snapshots).length, 6);
});

test('B-1955 qa2: a legacy dir that becomes busy after planning is kept (re-checked under the lease)', async (t) => {
    const env = sweepFixture(t);
    const jobs = sweepScene(env);
    const busy = path.join(env.parent, 'nassaj-build-2.3.1.2');
    let calls = 0;
    const { result } = await sweep(env, jobs, { listBusyPaths: () => (calls++ === 0 ? [] : [busy]) });
    assert.ok(calls >= 2, 'the busy scan runs again right before the rename');
    assert.ok(fs.existsSync(busy), 'busy dir stays');
    assert.deepEqual(result.leftovers.legacyRemoved, ['nassaj-1.41-staging']);
    assert.ok(result.leftovers.legacyKept.some((entry) => entry.name === 'nassaj-build-2.3.1.2' && entry.reason === 'in_use'));
    assert.deepEqual(fs.readdirSync(env.parent).filter((name) => name.startsWith('.retired-')), []);
});

test('B-1955 qa2: legacy dirs are retired to a sibling under the lease; a crash-left retired sibling is deleted next sweep', async (t) => {
    const env = sweepFixture(t);
    const jobs = sweepScene(env);
    const crashLeft = nassajTree(path.join(env.parent, '.retired-nassaj-build-2.3.0.9-0123456789ab'));
    const decoy = nassajTree(path.join(env.parent, '.retired-something-else-0123456789ab'));
    const { result } = await sweep(env, jobs);
    assert.deepEqual(result.leftovers.legacyRemoved.sort(), ['nassaj-1.41-staging', 'nassaj-build-2.3.0.9', 'nassaj-build-2.3.1.2']);
    assert.equal(fs.existsSync(crashLeft), false);
    assert.ok(fs.existsSync(decoy), 'only Nassaj-named retired siblings are touched');
});

test('B-1955: a leftover failure never fails the sweep or the candidate retention', async (t) => {
    const env = sweepFixture(t);
    const jobs = sweepScene(env);
    const { result } = await sweep(env, jobs, { listBusyPaths: () => { throw new Error('proc unreadable'); } });
    assert.equal(result.status, 'done');
    assert.deepEqual(result.removed, ['update-c']);
    assert.equal(result.leftovers.status, 'error');
    assert.ok(fs.existsSync(path.join(env.parent, 'nassaj-build-2.3.1.2')), 'fail closed: nothing deleted');
    assert.equal(fs.readdirSync(env.snapshots).length, 6);
});

test('B-1955: a throwing audit sink or kill switch never breaks the sweep', async (t) => {
    const env = sweepFixture(t);
    const jobs = sweepScene(env);
    const off = await sweep(env, jobs, { settings: settings({ enabled: false }) });
    assert.equal(off.result.leftovers.status, 'skipped');
    assert.ok(fs.existsSync(path.join(env.parent, 'nassaj-build-2.3.1.2')));
    const { result } = await sweep(env, jobs, { audit: () => { throw new Error('db locked'); } });
    assert.equal(result.status, 'done');
    assert.equal(result.leftovers.status, 'done');
});

test('B-1955: an unsafe journal (MANUAL) prunes no leftovers either', async (t) => {
    const env = sweepFixture(t);
    const jobs = sweepScene(env);
    const update = await env.gate.beginUpdate({ transactionId: 'update-transaction-1234', expectedVersion: '1.44.0.2',
        originalHead: 'a'.repeat(40), targetCommit: 'b'.repeat(40) }, { waitMs: 100 });
    update.declareManual();
    const { result } = await sweep(env, jobs);
    assert.equal(result.status, 'skipped');
    assert.ok(fs.existsSync(path.join(env.parent, 'nassaj-build-2.3.1.2')));
    assert.equal(fs.readdirSync(env.snapshots).length, 6);
});

test('B-1955: with no candidates directory the leftovers are still pruned', async (t) => {
    const env = sweepFixture(t);
    const jobs = sweepScene(env);
    fs.rmSync(env.candidates, { recursive: true, force: true });
    const { result } = await sweep(env, jobs);
    assert.equal(result.status, 'done');
    assert.deepEqual(result.leftovers.legacyRemoved.sort(), ['nassaj-1.41-staging', 'nassaj-build-2.3.1.2']);
});
