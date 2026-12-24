/**
 * T-2255 (ADR-276 D7): Claude's input, over which the callbacks answer, never closes while Claude still works.
 * The processes are real; `taskkill` does not exist here, so a stand-in kills what its arguments name.
 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, beforeEach, mock, test } from 'node:test';

import { windowsClaudeRun } from './windows-claude-process.js';

let killed = [];
let taskkillWorks = true;
before(() => {
    mock.method(childProcess, 'execFile', (file, args, options, done) => {
        killed.push(args);
        // Later, as the real one: the input must stay open all that time.
        setTimeout(() => {
            if (taskkillWorks) process.kill(Number(args[1]), 'SIGKILL');
            done(taskkillWorks ? null : new Error('taskkill failed'));
        }, 150);
    });
    syncBuiltinESMExports();
});
after(() => { mock.restoreAll(); syncBuiltinESMExports(); });
beforeEach(() => { [killed, taskkillWorks] = [[], true]; });

/** Says `ready`, then `input closed` once its input ends, and leaves with 3. */
const CLAUDE = "process.stdout.write('ready'); process.stdin.resume().on('end', () => { process.stdout.write('input closed'); process.exit(3); });";

async function start(run) {
    const child = run.spawn({ command: process.execPath, args: ['-e', CLAUDE], env: process.env, signal: new AbortController().signal });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    await once(child.stdout, 'data');
    return { child, exit: new Promise((resolve) => { child.on('exit', (...how) => resolve(how)); }), output: () => output };
}

for (const works of [true, false]) {
    test(`an end by the SDK kills the tree with the input still open (taskkill ${works ? 'works' : 'fails'})`, async () => {
        taskkillWorks = works;
        const { child, exit, output } = await start(windowsClaudeRun());
        child.stdin.end();
        assert.equal(child.stdin.writableEnded, false);
        child.stdin.write('an answer of a callback on its way\n');
        assert.deepEqual(await exit, [0, null], 'the SDK reports no crash');
        assert.deepEqual([child.exitCode, child.signalCode], [0, null]);
        assert.equal(killed.length, 1);
        assert.deepEqual(killed[0].slice(2), ['/T', '/F']);
        assert.equal(output(), 'ready');
    });
}

test('a run with nothing left closes its input and leaves by itself', async () => {
    const run = windowsClaudeRun();
    const { child, exit, output } = await start(run);
    run.nothingLeft();
    child.stdin.end();
    assert.deepEqual(await exit, [3, null]);
    assert.deepEqual([child.exitCode, killed.length, output()], [3, 0, 'readyinput closed']);
});

test('a crash of Claude itself is reported as it is', async () => {
    const { child, exit } = await start(windowsClaudeRun());
    child.kill('SIGTERM');
    assert.deepEqual(await exit, [null, 'SIGTERM']);
});

test('why Claude ended by itself is logged without its secrets; an end by this server is not', async () => {
    const warn = mock.method(console, 'warn', () => {});
    // The Claude of an earlier test leaves with 3 and may be logged only now.
    const failures = () => warn.mock.calls.map((call) => call.arguments[1]).filter(({ code }) => code === 1);
    const own = 'local-0123-credential-of-this-run';
    const program = `process.stderr.write('x'.repeat(200000) + ' first ' + process.env.EXAMPLE_API_KEY + ' ghp_' + 'aB3'.repeat(12) + ' no shell was found', () => process.exit(1))`;
    const options = { command: process.execPath, args: ['-e', program], env: { ...process.env, EXAMPLE_API_KEY: own }, signal: new AbortController().signal };
    try {
        const child = windowsClaudeRun().spawn(options);
        assert.deepEqual(await once(child, 'exit'), [1, null]);
        for (let tries = 0; failures().length === 0 && tries < 200; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
        assert.equal(failures().length, 1);
        const [{ stderr }] = failures();
        assert.match(stderr, /first .* no shell was found$/);
        assert.ok(!stderr.includes(own) && !stderr.includes('aB3aB3'), stderr);
        assert.ok(stderr.length <= 2048);

        const logged = warn.mock.calls.length;
        const { child: stopped, exit } = await start(windowsClaudeRun());
        stopped.stdin.end();
        await exit;
        await new Promise((resolve) => { setTimeout(resolve, 400); });
        assert.equal(warn.mock.calls.length, logged);
    } finally {
        warn.mock.restore();
    }
});

test('a long credential of many lines at the cut of the log is still masked whole', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const own = Array.from({ length: 200 }, (_, line) => `line${line}-${'k'.repeat(60)}`).join('\n');
    const options = { command: process.execPath, args: ['-e', "process.stderr.write(process.env.EXAMPLE_API_KEY + ' the end', () => process.exit(4))"],
        env: { ...process.env, EXAMPLE_API_KEY: own }, signal: new AbortController().signal };
    const failures = () => warn.mock.calls.map((call) => call.arguments[1]).filter(({ code }) => code === 4);
    try {
        windowsClaudeRun().spawn(options);
        for (let tries = 0; failures().length === 0 && tries < 200; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
        assert.match(failures()[0].stderr, /the end$/);
        assert.ok(!failures()[0].stderr.includes('kkkk'));
    } finally {
        warn.mock.restore();
    }
});

test('a program that is not there is reported, and its question ends', async () => {
    const run = windowsClaudeRun();
    const question = run.prompt('why?');
    assert.equal((await question.next()).value.message.content[0].text, 'why?');
    const child = run.spawn({ command: '/nonexistent/claude', args: [], env: {}, signal: new AbortController().signal });
    const [error] = await new Promise((resolve) => { child.on('error', (...all) => resolve(all)); });
    assert.equal(error.code, 'ENOENT');
    assert.equal((await question.next()).done, true);
});

test('the question keeps its input open until Claude is gone', async () => {
    const run = windowsClaudeRun();
    const question = run.prompt('why?');
    await question.next();
    const { child } = await start(run);
    let over = false;
    const end = question.next().then(() => { over = true; });
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(over, false);
    child.stdin.end();
    await end;
});
