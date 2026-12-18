/**
 * B-1315: the commit arbiter and the update-button control writers share one preview sequence space.
 * Owner terms: pressing the update button and then committing from the Git panel never produces two
 * records with the same number. Each test builds its own temp git repo under /var/tmp.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import test from 'node:test';
import { acquireLease, captureRequest, commitRequest, reservePreviewReplay } from '../session-commit-arbiter.mjs';
import { reserveFullUpdateWaiter } from './client-publication-control.mjs';
import { cancelLocalUpdate, prepareLocalUpdate } from './local-update-control.mjs';
import { reservePreviewSequence } from './preview-sequence.mjs';

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const sequenceFile = repo => path.join(repo, '.git', 'nassaj', 'commit-arbiter', 'sequence.json');
const controlFile = (repo, sequence) => path.join(repo, '.git', `nassaj-preview-oid-event-control-${String(sequence).padStart(16, '0')}.json`);

/** Preview snapshots are written read-only; make them writable before removal. */
function removeTree(root) {
    const writable = entry => {
        const stat = fs.lstatSync(entry);
        if (stat.isSymbolicLink()) return;
        fs.chmodSync(entry, stat.isDirectory() ? 0o700 : 0o600);
        if (stat.isDirectory()) for (const child of fs.readdirSync(entry)) writable(path.join(entry, child));
    };
    writable(root);
    fs.rmSync(root, { recursive: true, force: true });
}

function fixture(t) {
    const repo = fs.mkdtempSync(path.join('/var/tmp', 'nassaj-preview-sequence-'));
    t.after(() => removeTree(repo));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'Sequence Test');
    git(repo, 'config', 'user.email', 'sequence@example.invalid');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src/client.txt'), 'old\n');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'old\n');
    git(repo, 'add', 'src/client.txt', 'notes.txt');
    git(repo, 'commit', '-qm', 'chore: baseline');
    return { repo, oid: git(repo, 'rev-parse', 'HEAD') };
}

/** Commit one owned path through the arbiter, exactly as the Git panel does. */
function panelCommit(repo, file, session) {
    fs.writeFileSync(path.join(repo, file), `${session}\n`);
    const lease = acquireLease({ repo, session, paths: [file], isolation: 'worktree' });
    const request = captureRequest({ repo, session, generation: lease.generation, paths: [file] });
    return commitRequest({ repo, requestId: request.requestId, message: `fix: ${session}` });
}

/** A separate process that reserves `count` arbiter sequences through preview replays. */
function arbiterReplayChild(repo, oid, count) {
    const moduleUrl = new URL('../session-commit-arbiter.mjs', import.meta.url).href;
    const source = [
        `import { reservePreviewReplay } from ${JSON.stringify(moduleUrl)};`,
        'const sequences = [];',
        `for (let i = 0; i < ${count}; i += 1) {`,
        `  const result = await reservePreviewReplay({ repo: ${JSON.stringify(repo)}, replayId: 'race-' + i, oid: ${JSON.stringify(oid)}, domains: ['client'] });`,
        '  sequences.push(result.sequence);',
        '}',
        'process.stdout.write(JSON.stringify(sequences));',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((resolve, reject) => {
        let stdout = '', stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.once('error', reject);
        child.once('exit', code => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`arbiter child exited ${code}: ${stderr}`))));
    });
}

const duplicates = values => values.filter((value, index) => values.indexOf(value) !== index);

test('owner terms: update button then Git panel commit get N and N+1', async t => {
    const { repo, oid } = fixture(t);
    const waiter = await reserveFullUpdateWaiter(repo, { requestId: 'release-update:job-1', ownerId: '1', sourceOid: oid });
    const committed = panelCommit(repo, 'src/client.txt', 'after-button');
    assert.equal(waiter.sequence, 1);
    assert.equal(committed.sequence, 2);
});

test('a commit with no preview domains still advances the number the update button sees', async t => {
    const { repo, oid } = fixture(t);
    const committed = panelCommit(repo, 'notes.txt', 'no-domains');
    assert.equal(committed.sequence, 1);
    assert.equal(git(repo, 'for-each-ref', 'refs/nassaj/previews/v1/events/'), '', 'fixture must create no event refs');
    const waiter = await reserveFullUpdateWaiter(repo, { requestId: 'release-update:job-2', ownerId: '1', sourceOid: oid });
    assert.equal(waiter.sequence, 2);
});

test('local-main preparation after a domainless commit takes the next number', async t => {
    const { repo } = fixture(t);
    const committed = panelCommit(repo, 'notes.txt', 'before-local-update');
    const head = git(repo, 'rev-parse', 'HEAD');
    const local = await prepareLocalUpdate(repo, { mode: 'local-main', expectedOid: head, ownerId: '1', idempotencyKey: 'local-1' });
    assert.equal(local.sequence, committed.sequence + 1);
});

test('pruned control records never lower the next number; a replayed requestId keeps its number', async t => {
    const { repo, oid } = fixture(t);
    const input = { requestId: 'release-update:job-3', ownerId: '1', sourceOid: oid };
    const first = await reserveFullUpdateWaiter(repo, input);
    assert.equal((await reserveFullUpdateWaiter(repo, input)).sequence, first.sequence);
    fs.rmSync(controlFile(repo, first.sequence));
    const next = await reserveFullUpdateWaiter(repo, { ...input, requestId: 'release-update:job-4' });
    assert.equal(next.sequence, first.sequence + 1);
    assert.equal(JSON.parse(fs.readFileSync(sequenceFile(repo), 'utf8')).last, next.sequence);
});

test('race: arbiter child process against in-process waiters and local updates never shares a number', async t => {
    const { repo, oid } = fixture(t);
    const rounds = 40;
    const child = arbiterReplayChild(repo, oid, rounds);
    child.catch(() => {});
    const control = [];
    for (let i = 0; i < rounds; i += 1) {
        if (i % 3 === 2) {
            const local = await prepareLocalUpdate(repo, { mode: 'local-main', expectedOid: oid, ownerId: '1', idempotencyKey: `race-local-${i}` });
            await cancelLocalUpdate(repo, { mode: 'local-main', ownerId: '1', sequence: local.sequence, expectedRevision: local.revision });
            control.push(local.sequence);
        } else {
            control.push((await reserveFullUpdateWaiter(repo, { requestId: `release-update:race-${i}`, ownerId: '1', sourceOid: oid })).sequence);
        }
    }
    const arbiter = await child;
    const all = [...arbiter, ...control];
    assert.equal(all.length, rounds * 2);
    assert.deepEqual(duplicates(all), [], `shared numbers: arbiter=${arbiter} control=${control}`);
});

test('a corrupt sequence.json fails closed on both sides with one repairable code', async t => {
    const { repo, oid } = fixture(t);
    await reserveFullUpdateWaiter(repo, { requestId: 'release-update:job-5', ownerId: '1', sourceOid: oid });
    fs.writeFileSync(sequenceFile(repo), '{"schema":1,"last":');
    await assert.rejects(reserveFullUpdateWaiter(repo, { requestId: 'release-update:job-6', ownerId: '1', sourceOid: oid }),
        { code: 'preview_sequence_state_corrupt' });
    await assert.rejects(reservePreviewReplay({ repo, replayId: 'corrupt', oid, domains: ['client'] }),
        { code: 'preview_sequence_state_corrupt' });
    fs.writeFileSync(sequenceFile(repo), JSON.stringify({ schema: 1, last: -3 }));
    assert.throws(() => reservePreviewSequence(repo), { code: 'preview_sequence_state_corrupt' });
    fs.writeFileSync(sequenceFile(repo), JSON.stringify({ schema: 1, last: 40 }));
    assert.equal((await reserveFullUpdateWaiter(repo, { requestId: 'release-update:job-6', ownerId: '1', sourceOid: oid })).sequence, 41);
});

test('a Git panel commit fails closed with a code, HEAD and index untouched, when the event lock stays busy', async t => {
    const { repo, oid } = fixture(t);
    const lock = path.join(repo, '.git', 'nassaj-preview-event-mutation.lock');
    const holder = spawn('flock', ['-x', lock, 'sleep', '30'], { stdio: 'ignore' });
    t.after(() => holder.kill('SIGKILL'));
    await new Promise(resolve => setTimeout(resolve, 300));
    const started = Date.now();
    assert.throws(() => panelCommit(repo, 'src/client.txt', 'busy-lock'), { code: 'preview_sequence_lock_timeout' });
    const waited = Date.now() - started;
    assert.ok(waited >= 9_000 && waited < 20_000, `waited ${waited} ms`);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), oid);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'index.lock')), false, 'the default index lock must be released');
});

test('symlinked sequence state is refused as unsafe and the link target is never written', t => {
    const { repo } = fixture(t);
    const outside = fs.mkdtempSync(path.join('/var/tmp', 'nassaj-preview-sequence-target-'));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const target = path.join(outside, 'sequence.json');
    fs.writeFileSync(target, JSON.stringify({ schema: 1, last: 7 }));
    fs.mkdirSync(path.dirname(sequenceFile(repo)), { recursive: true });
    fs.symlinkSync(target, sequenceFile(repo));
    assert.throws(() => reservePreviewSequence(repo), { code: 'preview_sequence_state_unsafe' });
    assert.equal(fs.readFileSync(target, 'utf8'), JSON.stringify({ schema: 1, last: 7 }));

    fs.rmSync(path.dirname(sequenceFile(repo)), { recursive: true });
    fs.symlinkSync(outside, path.dirname(sequenceFile(repo)));
    assert.throws(() => reservePreviewSequence(repo), { code: 'preview_sequence_state_unsafe' });
    assert.deepEqual(fs.readdirSync(outside), ['sequence.json']);
    assert.equal(fs.readFileSync(target, 'utf8'), JSON.stringify({ schema: 1, last: 7 }));
});
