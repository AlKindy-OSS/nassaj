// upgrade-path-return-legs.test.mjs — the return legs' own logic (ADR-283 S0, B-2134).
//
// Fast tests: the fault injection, the synthetic release, the wait for the fault, the
// readable-page and database checks, and the mandatory return policy. The real legs run
// through `node scripts/release-upgrade-path-gate.mjs --only automatic-return`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { LEAVES_LEG } from './lib/upgrade-path-candidate-leaves.mjs';
import { git } from './lib/upgrade-path-gate-git.mjs';
import {
    LEGS, RETURN_ONLY, RETURN_SELECTIONS, decideUpgradePath, formatUpgradePathReport, runReturnLegsOnly,
} from './lib/upgrade-path-gate.mjs';
import { GATE_DISCOVERY_TTL_MS, npmShimScript } from './lib/upgrade-path-leaves-node.mjs';
import { RETURN_LEGS, databaseDigest, manualPageProblems, waitForFault, waitForOffer } from './lib/upgrade-path-return-legs.mjs';
import { FAULT_SOURCE_FILE, commitSyntheticRelease, injectFault, publishRelease } from './lib/upgrade-path-synthetic-release.mjs';
import { parseArgs } from './release-upgrade-path-gate.mjs';

const TMPBASE = process.env.TMPDIR || '/var/tmp';
const IDS = RETURN_LEGS.map((leg) => leg.id);
const WAITING = RETURN_LEGS.filter((leg) => !leg.enforced).map((leg) => leg.id);

/** A private scratch directory removed after the test. */
function scratch(t, prefix) {
    const dir = mkdtempSync(path.join(TMPBASE, prefix));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('both faults find their anchor once in the application entry of this tree', () => {
    const source = readFileSync(FAULT_SOURCE_FILE, 'utf8');
    const load = injectFault(source, 'load');
    assert.doesNotMatch(load, /^startServer\(\);$/m, 'the release throws instead of starting');
    assert.match(load, /throw new Error\('UPGRADE_GATE_FAULT_LOAD'\);\n$/);
    const migration = injectFault(source, 'migration');
    assert.match(migration, /await initializeDatabase\([^\n]*\n[^\n]*CREATE TABLE upgrade_gate_new_release/, 'it throws after the migrations');
    assert.match(migration, /^startServer\(\);$/m);
});

test('a moved or repeated anchor fails the gate instead of building a healthy release', () => {
    assert.throws(() => injectFault('main();\n', 'load'), /needs its anchor once .* found 0/);
    assert.throws(() => injectFault('startServer();\nstartServer();\n', 'load'), /found 2/);
    assert.throws(() => injectFault('startServer();\n', 'other'), /unknown fault/);
});

/** A bare repository with one commit that holds a manifest and an executable entry. */
function bareRemote(dir) {
    const source = path.join(dir, 'source');
    mkdirSync(path.join(source, 'server'), { recursive: true });
    git(source, ['init', '-q', '-b', 'main']);
    writeFileSync(path.join(source, 'package.json'), '{"version":"1.0.0.2"}\n');
    writeFileSync(path.join(source, 'package-lock.json'), '{}\n');
    writeFileSync(path.join(source, FAULT_SOURCE_FILE), 'boot();\nstartServer();\n', { mode: 0o755 });
    git(source, ['add', '.']);
    git(source, ['commit', '-q', '-m', 'one']);
    const bare = path.join(dir, 'remote.git');
    git(dir, ['clone', '-q', '--bare', source, bare]);
    return { bare, candidateCommit: git(bare, ['rev-parse', 'main']) };
}

test('a broken release changes only the version and the faulty entry; the repaired one follows it', (t) => {
    const { bare, candidateCommit } = bareRemote(scratch(t, 'return-release-'));
    const broken = commitSyntheticRelease({ bare, candidateCommit, version: '1.0.0.3', fault: 'load' });
    assert.deepEqual(git(bare, ['diff', '--name-only', candidateCommit, broken]).split('\n'), ['package.json', FAULT_SOURCE_FILE]);
    assert.match(git(bare, ['ls-tree', broken, '--', FAULT_SOURCE_FILE]), /^100755 /, 'the file mode is kept');
    const repaired = commitSyntheticRelease({ bare, candidateCommit, version: '1.0.0.4', parent: broken });
    assert.deepEqual(git(bare, ['diff', '--name-only', candidateCommit, repaired]).split('\n'), ['package.json']);
    assert.equal(git(bare, ['rev-parse', `${repaired}^`]), broken);
    publishRelease(bare, { commit: repaired, tag: 'v1.0.0.4' });
    assert.equal(git(bare, ['rev-parse', 'main']), repaired);
    assert.equal(git(bare, ['cat-file', '-t', 'v1.0.0.4']), 'tag', 'an annotated release tag');
});

test('the npm shim picks the installed tree with the identical lockfile, and refuses a third one', (t) => {
    const dir = scratch(t, 'return-npm-');
    const roots = ['candidate', 'previous'].map((name) => {
        const root = path.join(dir, name);
        mkdirSync(path.join(root, 'node_modules'), { recursive: true });
        writeFileSync(path.join(root, 'node_modules', 'tree'), name);
        writeFileSync(path.join(root, 'package-lock.json'), `{"lock":"${name}"}\n`);
        return root;
    });
    const shim = path.join(dir, 'npm');
    writeFileSync(shim, npmShimScript({ candidateRoot: roots[1], installedRoots: roots, npmPath: '/bin/echo' }), { mode: 0o700 });
    const install = (lock) => {
        const cwd = mkdtempSync(path.join(dir, 'staging-'));
        writeFileSync(path.join(cwd, 'package-lock.json'), `{"lock":"${lock}"}\n`);
        const { status } = spawnSync(shim, ['ci'], { cwd });
        return status === 0 ? readFileSync(path.join(cwd, 'node_modules', 'tree'), 'utf8') : status;
    };
    assert.equal(install('candidate'), 'candidate');
    assert.equal(install('previous'), 'previous');
    assert.equal(install('unknown'), 1);
});

/** Drive waitForFault on a fake clock; `script(ms)` gives {journal, job, fault}. */
function followToFault(script, extra = {}) {
    let time = 0;
    return waitForFault({ limits: { faultMs: 60_000, pollMs: 100 }, now: () => time, sleep: async (ms) => { time += ms; },
        readJournal: () => script(time).journal ?? null, readFault: () => script(time).fault ?? null,
        observeJob: async () => ({ job: script(time).job }), ...extra });
}

test('the wait ends at the fault, records the gate on the way and shows every journal to the hook', async () => {
    const phases = [];
    const result = await followToFault((time) => (time < 2000 ? { job: { state: 'staging' } }
        : { journal: { state: 'UPDATING', phase: 'BOOTSTRAP_CLAIMED', gateClosed: true }, fault: time < 3000 ? null : { fault: 'load' } }),
    { onJournal: (journal) => phases.push(journal?.phase) });
    assert.deepEqual(result.fault, { fault: 'load' });
    assert.deepEqual(result.timeline.map((step) => step.state), ['staging', 'UPDATING/BOOTSTRAP_CLAIMED', 'fault:load']);
    assert.ok(phases.includes('BOOTSTRAP_CLAIMED'));
});

test('an update that dies before the restart is a harness failure, never read as a missing return', async () => {
    const dead = await followToFault(() => ({ job: { state: 'failed', errorCode: 'release_fetch_failed' } }));
    assert.equal(dead.failure.code, 'return_update_never_restarted');
    assert.match(dead.failure.detail, /release_fetch_failed/);
    const silent = await followToFault(() => ({ job: { state: 'staging' } }));
    assert.equal(silent.failure.code, 'return_fault_not_reached');
});

test('the MANUAL page must be a 503 page naming the failed version', () => {
    const page = { status: 503, contentType: 'text/html; charset=utf-8', failedVersion: '1.0.0.3',
        body: '<!doctype html><html lang="ar"><body>1.0.0.3</body></html>' };
    assert.deepEqual(manualPageProblems(page), []);
    const json = manualPageProblems({ ...page, contentType: 'application/json', body: '{"error":"maintenance"}' });
    assert.equal(json.length, 3);
    assert.match(manualPageProblems({ ...page, body: '<html></html>' }).join(), /not named/);
});

test('the database digest ignores page layout and sees any changed row or table', (t) => {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const dir = scratch(t, 'return-db-');
    const file = path.join(dir, 'live.sqlite');
    const copy = path.join(dir, 'copy.sqlite');
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE a (v TEXT); INSERT INTO a VALUES (1), (2), (3); DELETE FROM a WHERE v = 2');
    db.prepare('VACUUM INTO ?').run(copy);
    assert.equal(databaseDigest(file, Database), databaseDigest(copy, Database), 'rows still in the WAL count');
    db.exec("UPDATE a SET v = 'x' WHERE v = 3");
    assert.notEqual(databaseDigest(file, Database), databaseDigest(copy, Database));
    db.exec("UPDATE a SET v = '3' WHERE v = 'x'; CREATE TABLE b (v)");
    assert.notEqual(databaseDigest(file, Database), databaseDigest(copy, Database));
    db.close();
});

/** A full gate report; every gate leg passes unless `legs` is given. */
function gateReport(legs = Object.fromEntries(LEGS.map(({ id }) => [id, { ok: true }]))) {
    return { previousTag: 'v1.0.0.1', previousCommit: 'a'.repeat(40), candidateCommit: 'c'.repeat(40),
        candidateVersion: '1.0.0.2', legs };
}

test('all three return legs block the release after candidate-leaves', () => {
    assert.deepEqual(IDS, ['return-after-load-failure', 'stop-after-migration-failure', 'return-with-edited-source']);
    assert.deepEqual(WAITING, []);
    const enforced = RETURN_LEGS.filter((leg) => leg.enforced).map(({ id }) => ({ id, blocking: true }));
    assert.deepEqual(LEGS.slice(LEGS.findIndex((leg) => leg.id === LEAVES_LEG) + 1), enforced);
    const decision = decideUpgradePath(gateReport());
    assert.equal(decision.verdict, 'pass');
});

test('in full and targeted runs every return leg blocks: a failed, skipped or missing one fails', () => {
    for (const result of [{ ok: false, code: 'return_previous_version_not_serving', detail: 'gate UPDATING' },
        { ok: false, skipped: true, code: 'skipped' }, undefined]) {
        for (const id of IDS) {
            assert.equal(decideUpgradePath(gateReport({ ...gateReport().legs, [id]: result })).verdict, 'fail');
            const decision = decideUpgradePath({ ...gateReport({ [id]: result }), only: [id] });
            assert.equal(decision.verdict, 'fail');
            assert.deepEqual(decision.failures.map((item) => item.leg), [id]);
        }
    }
    const leg = { ok: false, code: 'x', detail: 'why', timeline: [{ at: 3, state: 'fault:load' }] };
    const failed = { ...gateReport({ [IDS[0]]: leg }), only: [IDS[0]] };
    const lines = formatUpgradePathReport(failed, decideUpgradePath(failed)).join('\n');
    assert.match(lines, /detail: why/);
    assert.match(lines, /timeline: 3s fault:load/);
});

test('--only accepts automatic-return and each leg id, and needs the previous tag', () => {
    assert.deepEqual(RETURN_SELECTIONS, [RETURN_ONLY, ...IDS]);
    for (const only of RETURN_SELECTIONS) {
        assert.equal(parseArgs(['--only', only, '--previous-tag', 'v1.0.0.1', '--candidate-ref', 'HEAD']).only, only);
        assert.throws(() => parseArgs(['--only', only, '--candidate-ref', 'HEAD']), /--previous-tag/);
    }
});

test('runReturnLegsOnly runs the selected legs from the previous release to candidate + 1, then + 2', async (t) => {
    const dir = scratch(t, 'return-only-');
    const { bare: source, candidateCommit: previous } = bareRemote(dir);
    const candidate = commitSyntheticRelease({ bare: source, candidateCommit: previous, version: '1.0.0.3' });
    git(source, ['tag', 'v1.0.0.2', previous]);
    git(source, ['update-ref', 'refs/heads/main', candidate]);
    const install = (name, commit) => {
        const root = path.join(dir, name);
        git(dir, ['clone', '-q', source, root]);
        git(root, ['checkout', '-q', '--detach', commit]);
        writeFileSync(path.join(root, '.git', 'info', 'exclude'), 'node_modules/\n');
        mkdirSync(path.join(root, 'node_modules', 'tsx'), { recursive: true });
        return root;
    };
    const seen = [];
    const returnLeg = async (leg, ctx) => {
        seen.push([leg.id, ctx.previousVersion, ctx.brokenVersion, ctx.repairedVersion]);
        return { ok: true };
    };
    const options = { sourceRepo: source, previousTag: 'v1.0.0.2', previousRoot: install('prev', previous),
        candidateRoot: install('cand', candidate), candidateCommit: candidate, workParent: path.join(dir, 'work'), returnLeg };
    const all = await runReturnLegsOnly({ ...options, only: RETURN_ONLY });
    assert.deepEqual(seen, IDS.map((id) => [id, '1.0.0.2', '1.0.0.4', '1.0.0.5']));
    assert.deepEqual(all.only, IDS);
    assert.equal(decideUpgradePath(all).verdict, 'pass');
    assert.deepEqual((await runReturnLegsOnly({ ...options, only: IDS[1] })).only, [IDS[1]]);
});

test('T-2286: the repaired release must be offered within 30 s of being published', async () => {
    const clock = { at: 0 };
    const options = { now: () => clock.at, sleep: async (ms) => { clock.at += ms; } };
    const offeredAt = ms => async () => { if (clock.at < ms) throw new Error('still the old list'); };
    assert.deepEqual(await waitForOffer(offeredAt(6000), undefined, options), { waitedMs: 6000 });
    clock.at = 0;
    const late = await waitForOffer(offeredAt(300_000), undefined, options);
    assert.equal(late.failure.code, 'return_good_release_not_offered');
    assert.match(late.failure.detail, /still the old list/);
    assert.ok(clock.at < 40_000, 'it gives up shortly after the limit');
    clock.at = 0;
    const slowAnswer = async () => { clock.at += 45_000; };
    assert.match((await waitForOffer(slowAnswer, undefined, options)).failure.detail, /offered too late/);
    assert.ok(GATE_DISCOVERY_TTL_MS <= 5000);
});
