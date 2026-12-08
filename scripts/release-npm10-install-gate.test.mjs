import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { NPM10_SPEC, parseArgs, runNpm10InstallGate } from './release-npm10-install-gate.mjs';

const WORK = '/var/tmp/fake-npm10-gate';
const CLI = path.join(WORK, 'npm10', 'node_modules', 'npm', 'bin', 'npm-cli.js');
const TREE = path.join(WORK, 'tree');
const ELSPROBLEMS = JSON.stringify({ problems: [
    'invalid: postcss-selector-parser@6.1.6 node_modules/postcss-selector-parser',
    'extraneous: @img/sharp-wasm32@0.35.4 node_modules/@img/sharp-wasm32',
] });

/** A scripted spawnSync stand-in: records every call and answers by command shape. */
function fakeRun({ version = '10.9.8', ls = { status: 0, stdout: '{}' } } = {}) {
    const calls = [];
    const run = (cmd, args, opts = {}) => {
        calls.push({ cmd, args, opts });
        if (args[0] === CLI && args[1] === '-v') return { status: 0, stdout: `${version}\n` };
        if (args[0] === CLI && args[1] === 'ls') return ls;
        return { status: 0, stdout: '' };
    };
    return { run, calls };
}

const gate = run => runNpm10InstallGate({ sourceRoot: '/src', ref: 'dddd4444', workDir: WORK, run, log: () => {} });
const callIndex = (calls, predicate) => calls.findIndex(predicate);

test('installs the archived ref with npm 10, lifecycle scripts on, then lists the whole tree', () => {
    const { run, calls } = fakeRun();
    gate(run);
    const archive = callIndex(calls, c => c.cmd === 'git' && c.args.includes('archive'));
    const npm10 = callIndex(calls, c => c.cmd === 'npm' && c.args.includes(NPM10_SPEC));
    const ci = callIndex(calls, c => c.args[0] === CLI && c.args[1] === 'ci');
    const ls = callIndex(calls, c => c.args[0] === CLI && c.args[1] === 'ls');
    assert.ok(archive >= 0 && archive < ci && npm10 < ci && ci < ls, 'archive and npm 10 precede ci, ci precedes ls');
    assert.ok(calls[archive].args.includes('dddd4444'), 'the frozen ref is archived, not the working tree');
    assert.deepEqual(calls[ci].args.slice(1), ['ci', '--include=dev', '--no-audit', '--no-fund']);
    assert.equal(calls[ci].args.includes('--ignore-scripts'), false, 'postinstall is the trigger, so it must run');
    assert.deepEqual(calls[ls].args.slice(1), ['ls', '--all', '--json']);
    assert.equal(calls[ci].opts.cwd, TREE);
    assert.equal(calls[ci].opts.env.NODE_ENV, 'production', 'mirrors the in-app candidate install environment');
});

test('fails closed naming every npm ls problem (the 2.3.3.5 ELSPROBLEMS state)', () => {
    const { run, calls } = fakeRun({ ls: { status: 1, stdout: ELSPROBLEMS, stderr: 'npm error code ELSPROBLEMS' } });
    assert.throws(() => gate(run), err => /npm 10 dependency tree is invalid/.test(err.message)
        && err.message.includes('invalid: postcss-selector-parser@6.1.6')
        && err.message.includes('extraneous: @img/sharp-wasm32@0.35.4'));
    assert.ok(calls.some(c => c.cmd === 'rm' && c.args.at(-1) === WORK), 'the scratch install is removed on failure too');
});

test('passes and removes its scratch tree when npm 10 lists the tree cleanly', () => {
    const { run, calls } = fakeRun();
    const result = gate(run);
    assert.equal(result.npmVersion, '10.9.8');
    assert.equal(calls.at(-1).cmd, 'rm');
    assert.equal(calls.at(-1).args.at(-1), WORK);
});

test('refuses to vouch for the tree when the installed npm is not major 10', () => {
    const { run, calls } = fakeRun({ version: '11.16.0' });
    assert.throws(() => gate(run), /expected npm 10, got 11\.16\.0/);
    assert.equal(calls.some(c => c.args[1] === 'ci'), false);
});

test('a failing npm ci stops the gate before npm ls', () => {
    const calls = [];
    const run = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        if (args[1] === '-v') return { status: 0, stdout: '10.9.8' };
        return { status: args[1] === 'ci' ? 1 : 0, stdout: '', stderr: 'npm error code EUSAGE' };
    };
    assert.throws(() => gate(run), /npm 10 ci failed/);
    assert.equal(calls.some(c => c.args[1] === 'ls'), false);
});

test('parseArgs requires --work and defaults the ref to HEAD', () => {
    assert.deepEqual(parseArgs(['--work', '/var/tmp/w']), { ref: 'HEAD', workDir: '/var/tmp/w' });
    assert.deepEqual(parseArgs(['--ref', 'abc', '--work', '/var/tmp/w']), { ref: 'abc', workDir: '/var/tmp/w' });
    assert.throws(() => parseArgs([]), /--work <dir> is required/);
    assert.throws(() => parseArgs(['--work', '/tmp/w']), /tmpfs/);
});
