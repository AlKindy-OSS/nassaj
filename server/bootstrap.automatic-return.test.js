/**
 * ADR-283 (B-2134): a release that cannot start hands the site back to the previous one.
 *
 * Every case is a real activation (source, database snapshot, three exchanges, handoff),
 * a real SIGKILL of the activating process, and real server entries started from disk one
 * after another as PM2 would. Nothing in the gate, the recovery or bootstrap is stubbed.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
    generationsAt, git, killedOwnerAt, readJournal, sourceState,
} from './services/tests/source-activation-fixture.js';
import {
    applicationLog, createStartableReleases, databaseBytes, freePort, startRelease, supervise, TARGET_BEHAVIOUR,
} from './services/tests/startable-release-fixture.js';
import { createUpdateMaintenanceGate } from './services/update-maintenance-gate.js';

const PREVIOUS_SERVING = [
    { event: 'loaded', application: 'previous', bootstrap: 'previous' },
    { event: 'serving', application: 'previous', bootstrap: 'previous' },
];
const TARGET_LOADED = { event: 'loaded', application: 'target', bootstrap: 'target' };

/** Activate for real up to the handoff, then lose the activating process. */
async function handedOff(t, options, stopAt = 'HANDOFF') {
    const fixture = createStartableReleases(options);
    t.after(() => fixture.cleanup());
    await killedOwnerAt(fixture, stopAt);
    assert.equal(generationsAt(fixture), 'target');
    return fixture;
}

/** No start may ever load an application under the other generation's bootstrap. */
function assertNoMixedImport(fixture) {
    for (const entry of applicationLog(fixture)) assert.equal(entry.application, entry.bootstrap, JSON.stringify(entry));
}

function assertReturned(fixture, result, before) {
    assert.equal(result.outcome, 'serving', result.stderr.join('\n'));
    assert.deepEqual(applicationLog(fixture).slice(-2), PREVIOUS_SERVING);
    assertNoMixedImport(fixture);
    assert.deepEqual(databaseBytes(fixture), before, 'the return never writes the database');
    const journal = readJournal(fixture);
    assert.deepEqual({ state: journal.state, gateClosed: journal.gateClosed, recovery: journal.recovery, owner: journal.owner },
        { state: 'OPEN', gateClosed: false, recovery: 'ROLLED_BACK', owner: null });
    assert.equal(journal.returnFacts.transactionId, fixture.transactionId);
    assert.equal(journal.returnFacts.targetCommit, fixture.targetCommit);
    assert.equal(sourceState(fixture).atOriginal, true);
    assert.notEqual(generationsAt(fixture), 'target');
}

test('a target that throws while loading ends its process, and the previous release serves again', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.throwsAtLoad });
    const before = databaseBytes(fixture);
    const result = await supervise(fixture, { timeoutMs: 15_000 });
    assertReturned(fixture, result, before);
    assert.deepEqual(result.exits, [{ code: 1, signal: null }, { code: 1, signal: null }],
        'one start fails, one returns, the third is the previous release');
    assert.deepEqual(applicationLog(fixture), [TARGET_LOADED, ...PREVIOUS_SERVING], 'the target is tried exactly once');
});

test('a target killed before its migrations (out of memory, power) returns too', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.killedAtLoad });
    const before = databaseBytes(fixture);
    assertReturned(fixture, await supervise(fixture), before);
});

test('a target that hangs while loading is ended by the start timer and returned', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.hangsAtLoad, startHangMs: 500 });
    const before = databaseBytes(fixture);
    const result = await supervise(fixture, { timeoutMs: 15_000 });
    assertReturned(fixture, result, before);
    assert.match(result.stderr[0], /"event":"start_hang"/);
});

test('B3: the start timer ends with the migrations mark, so a slow migration is never killed', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.slowAfterMark, startHangMs: 500 });
    const result = await supervise(fixture);
    assert.deepEqual({ outcome: result.outcome, exits: result.exits }, { outcome: 'serving', exits: [] });
    assert.equal(readJournal(fixture).phase, 'ACTIVE_VERIFIED');
});

test('a healthy target starts once, under its own claim, and nothing is returned', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.healthy });
    const result = await supervise(fixture);
    assert.deepEqual({ outcome: result.outcome, exits: result.exits }, { outcome: 'serving', exits: [] });
    assert.deepEqual(applicationLog(fixture), [TARGET_LOADED, { ...TARGET_LOADED, event: 'serving' }]);
    const journal = readJournal(fixture);
    assert.deepEqual({ state: journal.state, phase: journal.phase, facts: journal.returnFacts ?? null },
        { state: 'OPEN', phase: 'ACTIVE_VERIFIED', facts: null });
    assert.equal(generationsAt(fixture), 'target');
    assert.equal(sourceState(fixture).atTarget, true);
});

test('once the migrations began, a target that dies is MANUAL and serves 503; no later start returns it', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.diesAfterMark });
    const before = databaseBytes(fixture);
    for (const exits of [1, 0]) {
        const result = await supervise(fixture);
        assert.equal(result.outcome, 'maintenance');
        assert.equal(result.exits.length, exits);
        const journal = readJournal(fixture);
        assert.deepEqual({ state: journal.state, phase: journal.phase, facts: journal.returnFacts ?? null, mark: journal.migrations },
            { state: 'MANUAL', phase: 'BOOTSTRAP_CLAIMED', facts: null, mark: { transactionId: fixture.transactionId, state: 'started' } });
        assert.equal(generationsAt(fixture), 'target');
    }
    assert.deepEqual(databaseBytes(fixture), before);
    assert.deepEqual(applicationLog(fixture), [TARGET_LOADED], 'the application is not imported behind the closed gate');
});

test('while the failed update holds the gate, a browser gets the readable page and a client gets JSON', async (t) => {
    const fixture = await handedOff(t, {}, 'MIGRATIONS_STARTED');
    const port = await freePort();
    const release = startRelease(fixture, { port });
    t.after(() => release.kill());
    const get = async (url, accept) => {
        for (;;) {
            assert.equal(release.running(), true, release.stderr());
            const response = await fetch(`http://127.0.0.1:${port}${url}`, { headers: { accept } }).catch(() => null);
            if (response) return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    };
    const page = await get('/', 'text/html,*/*;q=0.8');
    assert.equal(page.status, 503);
    assert.match(page.type, /^text\/html/);
    assert.ok(page.body.includes(fixture.identity.expectedVersion));
    assert.match(page.body, /already begun changing the database/);
    assert.ok(!page.body.includes(fixture.root) && !page.body.includes(fixture.transactionId));
    const api = await get('/api/projects', 'application/json');
    assert.deepEqual([api.status, JSON.parse(api.body)], [503, { error: 'maintenance', degradedReason: 'manual_recovery_required' }]);
    assert.equal(JSON.parse((await get('/health', 'text/html')).body).status, 'maintenance');
});

test('a refused claim (damaged snapshot) returns at the next start without reading the snapshot', async (t) => {
    const fixture = await handedOff(t);
    fs.writeFileSync(path.join(path.dirname(fixture.databasePath), 'nassaj-update-db-snapshots', fixture.transactionId,
        'pre-update.sqlite'), 'damaged');
    const before = databaseBytes(fixture);
    const result = await supervise(fixture);
    assertReturned(fixture, result, before);
    assert.equal(readJournal(fixture).returnFacts.reason, 'database_snapshot_unverified');
    assert.deepEqual(applicationLog(fixture), PREVIOUS_SERVING, 'the target application never ran');
});

for (const [label, prepare] of [
    ['never landed', () => {}],
    ['belongs to an earlier update', (fixture) => {
        const controlRoot = fixture.gate.paths.controlRoot;
        fs.writeFileSync(path.join(controlRoot, 'bootstrap-handoff.json'), JSON.stringify({
            schema: 'nassaj-source-update-bootstrap/v1', transactionId: 'update-an-earlier-transaction',
            epoch: 'epoch-of-an-earlier-update', tokenFilePath: fixture.gate.paths.token,
        }), { mode: 0o600 });
    }],
]) {
    test(`a handoff whose descriptor ${label} returns instead of looping`, async (t) => {
        const fixture = await handedOff(t, {}, 'HANDOFF_TORN');
        prepare(fixture);
        const before = databaseBytes(fixture);
        assertReturned(fixture, await supervise(fixture), before);
    });
}

test('an ordinary start with no update pending serves at once and leaves the journal alone', async (t) => {
    const fixture = createStartableReleases();
    t.after(() => fixture.cleanup());
    const before = readJournal(fixture);
    const result = await supervise(fixture);
    assert.deepEqual({ outcome: result.outcome, exits: result.exits }, { outcome: 'serving', exits: [] });
    assert.deepEqual(applicationLog(fixture), PREVIOUS_SERVING);
    assert.deepEqual(readJournal(fixture), before);
});

test('a release-changed file edited after the exchange: the previous release serves, degraded and named', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.throwsAtLoad });
    fs.writeFileSync(path.join(fixture.root, 'shipped.txt'), 'edited by hand\n');
    const before = databaseBytes(fixture);
    assert.equal((await supervise(fixture, { timeoutMs: 15_000 })).outcome, 'serving');
    assert.deepEqual(applicationLog(fixture).slice(-2), PREVIOUS_SERVING);
    assertNoMixedImport(fixture);
    const journal = readJournal(fixture);
    // The label is the one the previous version's doctor accepts; the observed state is beside it.
    assert.deepEqual({ state: journal.state, degraded: journal.degraded, tree: journal.sourceState.treeApplied, tx: journal.transactionId },
        { state: 'OPEN', degraded: 'source_tree_at_target', tree: 'mixed', tx: fixture.transactionId });
    assert.equal(fs.readFileSync(path.join(fixture.root, 'shipped.txt'), 'utf8'), 'edited by hand\n');
    assert.deepEqual(databaseBytes(fixture), before);
});

test('a detached HEAD leaves the source whole at the target instead of half moved', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.throwsAtLoad });
    git(fixture.root, 'checkout', '-q', '--detach');
    assert.equal((await supervise(fixture, { timeoutMs: 15_000 })).outcome, 'serving');
    assert.equal(sourceState(fixture).atTarget, true, 'no source file was written before the branch was refused');
    assert.deepEqual((({ state, degraded, sourceState: source }) => [state, degraded, source.treeApplied])(readJournal(fixture)),
        ['OPEN', 'source_tree_at_target', 'target']);
    // The manual step of ADR-283 §3.6: attach the branch at the same commit, then complete.
    git(fixture.root, 'switch', '-q', 'main');
    const done = await createUpdateMaintenanceGate({ projectPath: fixture.root }).completeSourceRollback({ waitMs: 2_000, dryRun: false });
    assert.equal(done.applied, true);
    assert.equal(sourceState(fixture).atOriginal, true);
});

test('a SIGKILL after any durable step of the return still ends on the previous release', async (t) => {
    const fixture = await handedOff(t, { target: TARGET_BEHAVIOUR.throwsAtLoad });
    const before = databaseBytes(fixture);
    const failed = startRelease(fixture, { port: 0 });
    t.after(() => failed.kill());
    assert.equal((await failed.exited).code, 1);
    // The same paths are restored for every step, so the sealed manifest stays valid.
    const saved = `${fixture.base}.saved`;
    t.after(() => fs.rmSync(saved, { recursive: true, force: true }));
    // `cp -a`, not cpSync: the snapshot reader refuses directories whose private mode was lost.
    execFileSync('cp', ['-a', fixture.base, saved]);
    const restore = () => {
        fs.rmSync(fixture.base, { recursive: true, force: true });
        execFileSync('cp', ['-a', saved, fixture.base]);
    };
    const whole = startRelease(fixture, { port: 0, killAt: 0 });
    assert.equal((await whole.exited).code, 1);
    const steps = Number(fs.readFileSync(`${fixture.log}.steps`, 'utf8'));
    assert.ok(steps > 20, `the return has ${steps} durable steps`);
    t.diagnostic(`killed after each of ${steps} durable steps`);
    for (let killAt = 1; killAt <= steps; killAt += 1) {
        restore();
        const killed = startRelease(fixture, { port: 0, killAt });
        assert.equal((await killed.exited).signal, 'SIGKILL', `step ${killAt}`);
        const result = await supervise(fixture);
        try { assertReturned(fixture, result, before); } catch (error) {
            error.message = `after step ${killAt} of ${steps}: ${error.message}`;
            throw error;
        }
    }
});
