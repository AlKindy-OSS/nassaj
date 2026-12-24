/**
 * ADR-283 (B-2134): when the gate may put the previous release back by itself.
 *
 * Real activations and real SIGKILLs. The only edits are checksum-sealed journal
 * rewrites, each reproducing one record that an older version, another transaction
 * or an unreadable /proc leaves behind.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { inspectGitRuntimeRecovery } from '../../scripts/lib/source-update-activation.mjs';

import {
    createActivationFixture, generationsAt, git, killedOwnerAt, readJournal, sourceState, startOwnerAt,
} from './tests/source-activation-fixture.js';
import { createUpdateMaintenanceGate } from './update-maintenance-gate.js';

const canonical = (value) => (Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value && typeof value === 'object'
        ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
        : JSON.stringify(value));

function rewriteJournal(fixture, patch) {
    const { checksum: _old, ...merged } = { ...readJournal(fixture), ...patch };
    const payload = JSON.parse(JSON.stringify(merged)); // an undefined patch value removes its field
    fs.writeFileSync(fixture.gate.paths.journal, JSON.stringify({
        ...payload, checksum: crypto.createHash('sha256').update(canonical(payload)).digest('hex'),
    }));
}

async function crashedAt(t, stopAt) {
    const fixture = createActivationFixture();
    t.after(() => fixture.cleanup());
    await killedOwnerAt(fixture, stopAt);
    return fixture;
}

const gateOf = (fixture, options = {}) => createUpdateMaintenanceGate({ projectPath: fixture.root, ...options });

async function assertStaysManual(fixture, options) {
    const status = await gateOf(fixture, options).recoverOrDeclareManual({ waitMs: 2_000 });
    assert.equal(status.state, 'MANUAL');
    assert.equal(generationsAt(fixture), 'target', 'no generation moved');
    assert.equal(sourceState(fixture).atTarget, true, 'no source file moved');
    const journal = readJournal(fixture);
    assert.deepEqual({ gateClosed: journal.gateClosed, owner: journal.owner }, { gateClosed: true, owner: null });
    return journal;
}

async function assertReturns(fixture, options) {
    assert.deepEqual(await gateOf(fixture, options).recoverOrDeclareManual({ waitMs: 2_000 }),
        { state: 'OPEN', recovered: true, phase: 'ROLLED_BACK' });
    assert.notEqual(generationsAt(fixture), 'target');
    assert.equal(sourceState(fixture).atOriginal, true);
    return readJournal(fixture);
}

test('the claim records an explicit `not_started` bound to its transaction, and the return keeps its facts', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    assert.deepEqual(readJournal(fixture).migrations, { transactionId: fixture.transactionId, state: 'not_started' });
    const { returnFacts } = await assertReturns(fixture);
    assert.deepEqual({ ...returnFacts, at: typeof returnFacts.at }, {
        transactionId: fixture.transactionId, targetCommit: fixture.targetCommit,
        version: fixture.identity.expectedVersion, reason: 'release_did_not_start', at: 'string',
    });
});

for (const [label, migrations] of [
    ['is missing (a journal from an older version)', undefined],
    ['belongs to another transaction', { transactionId: 'update-an-earlier-transaction', state: 'not_started' }],
    ['names no transaction', { state: 'not_started' }],
    ['is a bare string', 'not_started'],
]) {
    test(`B2: a claimed release whose migrations mark ${label} is MANUAL`, async (t) => {
        const fixture = await crashedAt(t, 'CLAIMED');
        rewriteJournal(fixture, { migrations });
        const journal = await assertStaysManual(fixture);
        assert.equal(journal.recoveryError, 'update_database_state_unknown');
        await assertStaysManual(fixture);
    });
}

test('a `started` mark is MANUAL, also with return facts of the same transaction beside it', async (t) => {
    const fixture = await crashedAt(t, 'MIGRATIONS_STARTED');
    rewriteJournal(fixture, { returnFacts: { transactionId: fixture.transactionId } });
    await assertStaysManual(fixture);
});

test('return facts of another transaction do not begin a return', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    rewriteJournal(fixture, { phase: 'ROLLBACK_PREPARED', state: 'MANUAL', owner: null, databaseState: 'PRE_CANDIDATE',
        returnFacts: { transactionId: 'update-an-earlier-transaction' } });
    await assertStaysManual(fixture);
});

/** Fail one write of the mark on either side of its rename, then lose the process, as a full disk would. */
for (const [side, expected] of [['before', 'returns'], ['after', 'is MANUAL']]) {
    test(`a mark write that fails ${side} its rename throws before any migration, and the next start ${expected}`, async (t) => {
        const fixture = await crashedAt(t, 'HANDOFF');
        const previousPath = process.env.DATABASE_PATH;
        process.env.DATABASE_PATH = fixture.databasePath;
        t.after(() => { if (previousPath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousPath; });
        const descriptor = JSON.parse(fs.readFileSync(path.join(fixture.gate.paths.controlRoot, 'bootstrap-handoff.json'), 'utf8'));
        const claim = await gateOf(fixture).claimBootstrapOwnership({ ...descriptor, waitMs: 2_000,
            applicationPath: path.join(fixture.root, 'dist-server', 'server', 'application.js') });
        const rename = fs.renameSync;
        fs.renameSync = (...args) => { if (side === 'after') rename(...args); throw new Error('EIO'); };
        try { assert.throws(() => claim.markMigrationsStarted(), /EIO/); } finally { fs.renameSync = rename; }
        claim.release();
        const owner = { ownerAlive: () => false }; // this test process claimed it and stands for the dead one
        if (side === 'before') await assertReturns(fixture, owner); else await assertStaysManual(fixture, owner);
    });
}

test('an owner that may still live is never returned over, and that fact outlives the cleared owner', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    const journal = await assertStaysManual(fixture, { ownerAlive: () => null });
    assert.deepEqual(journal.ownerLiveness, { transactionId: fixture.transactionId, state: 'unknown' });
    await assertStaysManual(fixture); // the next start reads a null owner, but not as proof of death
});

test('B2: the unknown liveness of an earlier transaction is ignored', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    rewriteJournal(fixture, { ownerLiveness: { transactionId: 'update-an-earlier-transaction', state: 'unknown' } });
    await assertReturns(fixture);
});

test('a MANUAL handoff with a null owner is returned: both locks held exclusively prove nobody owns it', async (t) => {
    const fixture = await crashedAt(t, 'HANDOFF');
    rewriteJournal(fixture, { state: 'MANUAL', owner: null, recoveryError: 'update_database_state_unknown' });
    const { returnFacts } = await assertReturns(fixture);
    // The generic verdict an old process leaves explains nothing, so the phase names the reason.
    assert.equal(returnFacts.reason, 'release_never_took_over');
});

test('a living claimed owner keeps the return out, whether or not it still holds its locks', async (t) => {
    const fixture = createActivationFixture();
    t.after(() => fixture.cleanup());
    const owner = await startOwnerAt(fixture, 'CLAIMED');
    t.after(() => owner.kill());
    const { sequence } = readJournal(fixture);
    await assert.rejects(gateOf(fixture).recoverOrDeclareManual({ waitMs: 200 }), /update_lock_contended/);
    assert.equal(readJournal(fixture).sequence, sequence);
    await owner.kill();
    await assertReturns(fixture);
});

test('a return that cannot finish is MANUAL and is taken up again by the next start', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    fs.chmodSync(fixture.manifestPath, 0o644);
    const first = await assertStaysManual(fixture);
    assert.equal(first.phase, 'ROLLBACK_PREPARED');
    fs.chmodSync(fixture.manifestPath, 0o600);
    const { returnFacts } = await assertReturns(fixture);
    assert.deepEqual(returnFacts, first.returnFacts, 'the first facts are kept');
});

/** The runtime_verifying job the handed-off update left, judged as the previous release judges it at boot. */
function settle(fixture) {
    const provenance = (directory) => JSON.parse(fs.readFileSync(path.join(fixture.root, directory, 'BUILD_PROVENANCE.json'), 'utf8'));
    return inspectGitRuntimeRecovery({
        projectRoot: fixture.root, controlRoot: fixture.gate.paths.controlRoot,
        journal: gateOf(fixture).readRecoveryEvidence(),
        runtime: { commit: provenance('dist-server').commit, serverBuildId: provenance('dist-server').buildId,
            clientBuildId: provenance('dist').buildId },
        job: { id: 'returned-job', strategy: 'git-checkout-v2', state: 'runtime_verifying', transaction_id: fixture.transactionId,
            activation_identity_sha256: crypto.createHash('sha256').update(JSON.stringify(fixture.action)).digest('hex'),
            release_commit: fixture.targetCommit, expected_version: fixture.action.version,
            expected_server_build_id: fixture.serverBuildId, expected_client_build_id: fixture.clientBuildId },
    });
}

test('a clean return settles its job as rolled_back at the next service start', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    await assertReturns(fixture);
    assert.equal(settle(fixture).next, 'rolled_back');
});

for (const exit of ['completeSourceRollback', 'reopenOnPreviousGeneration']) {
    test(`B1: a degraded return finished by ${exit} settles its job, and the next update may begin`, async (t) => {
        const fixture = await crashedAt(t, 'CLAIMED');
        const edited = path.join(fixture.root, 'shipped.txt');
        fs.writeFileSync(edited, 'edited by hand\n');
        const status = await gateOf(fixture).recoverOrDeclareManual({ waitMs: 2_000 });
        assert.deepEqual({ state: status.state, phase: status.phase, degraded: status.degraded },
            { state: 'OPEN', phase: 'REOPENED_PREVIOUS_DEGRADED', degraded: 'source_tree_at_target' });
        assert.equal(readJournal(fixture).sourceState.treeApplied, 'mixed');
        assert.equal(settle(fixture).next, null, 'the job waits while the source is not back');
        const next = { ...fixture.identity, transactionId: `${fixture.transactionId}-next` };
        await assert.rejects(gateOf(fixture).beginUpdate(next, { waitMs: 200 }), /update_source_state_degraded/);

        if (exit === 'completeSourceRollback') {
            const refused = await gateOf(fixture).completeSourceRollback({ waitMs: 2_000, dryRun: false });
            assert.match(refused.reason, /CAS mismatch: shipped\.txt/, 'the edit is never overwritten');
            git(fixture.root, 'checkout', '--', 'shipped.txt');
        } else git(fixture.root, 'reset', '-q', '--hard', fixture.originalHead);
        const applied = await gateOf(fixture)[exit]({ waitMs: 2_000, dryRun: false });
        assert.equal(applied.applied, true);
        assert.equal(sourceState(fixture).atOriginal, true);
        assert.equal(readJournal(fixture).recovery, 'ROLLED_BACK');
        assert.equal(settle(fixture).next, 'rolled_back');
        const update = await gateOf(fixture).beginUpdate(next, { waitMs: 200 });
        update.release();
    });
}

test('records of a returned transaction say nothing about the next one', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    await assertReturns(fixture);
    // The next update dies before its handoff: the ordinary rollback, with its own rules.
    const next = { ...fixture.identity, transactionId: `${fixture.transactionId}-next` };
    const update = await gateOf(fixture).beginUpdate(next, { waitMs: 200 });
    update.transition(['PREPARED'], 'BOOTSTRAP_CLAIMED');
    update.release();
    assert.deepEqual([readJournal(fixture).migrations, readJournal(fixture).returnFacts], [null, null], 'a new update clears them');
    // An older version begins an update without clearing them: the journal then copies them forward.
    rewriteJournal(fixture, { migrations: { transactionId: fixture.transactionId, state: 'not_started' } });
    const status = await gateOf(fixture, { ownerAlive: () => false }).recoverOrDeclareManual({ waitMs: 200 });
    assert.equal(status.state, 'MANUAL', 'the earlier `not_started` proves nothing here');
});

test('the facts of a failed update tell what a person needs, and nothing else', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    const facts = (patch) => { rewriteJournal(fixture, patch); return gateOf(fixture).readFailedUpdate(); };
    const mark = (state) => ({ transactionId: fixture.transactionId, state });
    const version = fixture.identity.expectedVersion;
    assert.equal(facts({}), null, 'an update still running is not a failed one');
    const manual = { state: 'MANUAL', owner: null };
    assert.deepEqual(facts({ ...manual, migrations: mark('started') }), { version, database: 'started', restartReturns: false });
    assert.deepEqual(facts({ migrations: undefined }), { version, database: 'unknown', restartReturns: false });
    assert.deepEqual(facts({ migrations: mark('not_started') }), { version, database: 'untouched', restartReturns: true });
    assert.deepEqual(facts({ phase: 'RESTARTING_HANDOFF', migrations: undefined }), { version, database: 'untouched', restartReturns: true });
    assert.deepEqual(facts({ ownerLiveness: { transactionId: fixture.transactionId, state: 'unknown' } }),
        { version, database: 'untouched', restartReturns: false });
    assert.equal(facts({ identity: { ...fixture.identity, expectedVersion: '<b>1</b>' } }).version, null);
    assert.equal(facts({ identity: { ...fixture.identity, kind: 'oid-pair' } }), null);
});

test('the last automatic return is published until the next update owns the journal', async (t) => {
    const fixture = await crashedAt(t, 'CLAIMED');
    const published = () => gateOf(fixture).readRecoveryEvidence().automaticReturn;
    assert.equal(published(), null);
    const { returnFacts } = await assertReturns(fixture);
    assert.deepEqual(published(), { transactionId: fixture.transactionId, version: fixture.identity.expectedVersion,
        reason: 'release_did_not_start', at: returnFacts.at });
    rewriteJournal(fixture, { transactionId: 'update-of-an-older-version' }); // which did not clear the field
    assert.equal(published(), null);
});
