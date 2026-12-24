/** T-2255 W3: a stopped harness leaves no process behind on Windows. The live tests run on the Windows runner. */
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mock, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { killWindowsChild, killWindowsChildNow, killWindowsTree, killWindowsTreeNow } from './kill-tree.js';

const onWindows = { skip: process.platform !== 'win32' && 'needs taskkill' };
const WAIT = 'setInterval(() => {}, 1000)';
/** Starts a child that starts a grandchild, and prints the pid of the grandchild. */
const parentScript = (isDetached) => `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(WAIT)}],
  { stdio: 'ignore', windowsHide: true, detached: ${isDetached} });
  process.stdout.write(c.pid + '\\n'); process.stdin.on('data', () => process.exit(0)); ${WAIT}`;

function isAlive(pid) {
    try { process.kill(pid, 0); return true; } catch { return false; }
}

async function endsSoon(pid) {
    for (let i = 0; i < 30 && isAlive(pid); i += 1) await delay(100);
    return !isAlive(pid);
}

async function startFamily({ isDetached = false } = {}) {
    const parent = spawn(process.execPath, ['-e', parentScript(isDetached)], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const [line] = await once(parent.stdout, 'data');
    return { parent, grandchild: Number(line) };
}

for (const [name, kill] of Object.entries({ killWindowsTree, killWindowsTreeNow })) {
    test(`${name} ends the harness and its grandchild`, onWindows, async () => {
        const { parent, grandchild } = await startFamily();
        assert.equal(isAlive(grandchild), true);
        assert.equal(await kill(parent.pid), true);
        assert.equal(await endsSoon(parent.pid), true);
        assert.equal(await endsSoon(grandchild), true);
    });
}

async function endParentOnly({ parent }) {
    const exited = once(parent, 'exit');
    parent.stdin.write('exit\n');
    await exited;
}

// libuv puts each child that is not detached in a job of its parent, and Windows ends that job with the parent.
test('a child of a Node harness ends with that harness, without taskkill', onWindows, async () => {
    const family = await startFamily();
    await endParentOnly(family);
    assert.equal(await endsSoon(family.grandchild), true);
});

test('known limit: a child outside the job of its ended parent survives, and taskkill reports a failure', onWindows, async () => {
    const family = await startFamily({ isDetached: true });
    await endParentOnly(family);
    try {
        assert.equal(await killWindowsTree(family.parent.pid), false);
        await delay(500);
        assert.equal(isAlive(family.grandchild), true);
    } finally {
        if (isAlive(family.grandchild)) process.kill(family.grandchild);
    }
});

test('when taskkill fails the child itself is ended; a child that has exited is left alone', async () => {
    const makeChild = (exitCode = null) => Object.assign(new EventEmitter(), { pid: 987654, exitCode, signalCode: null, killed: 0,
        kill() { this.killed += 1; this.emit('error', new Error('a failed kill must not end the server')); } });
    let works = false;
    let calls = 0;
    mock.method(childProcess, 'execFile', (file, args, options, done) => { calls += 1; done(works ? null : new Error('failed')); });
    mock.method(childProcess, 'spawnSync', () => { calls += 1; return { status: works ? 0 : null }; });
    syncBuiltinESMExports();
    try {
        for (const kill of [killWindowsChild, killWindowsChildNow]) {
            for (const [isWorking, exitCode, expected] of [[false, null, [1, 1]], [true, null, [1, 0]], [false, 0, [0, 0]]]) {
                works = isWorking;
                calls = 0;
                const child = makeChild(exitCode);
                await kill(child);
                assert.deepEqual([calls, child.killed], expected);
            }
        }
    } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
    }
});

test('taskkill of System32 runs without a shell, and only for a real process number', async () => {
    const calls = [];
    mock.method(childProcess, 'execFile', (file, args, options, done) => { calls.push([file, args, options.shell]); done(null); });
    mock.method(childProcess, 'spawnSync', (file, args, options) => { calls.push([file, args, options.shell]); return { status: 0 }; });
    mock.method(process, 'kill', () => assert.fail('no signal'));
    syncBuiltinESMExports();
    const { SystemRoot } = process.env;
    process.env.SystemRoot = 'D:\\Win';
    try {
        for (const pid of [undefined, null, 0, 4, -7, 1.5, '1234', '1 /IM *', NaN, process.pid]) {
            assert.equal(await killWindowsTree(pid), false);
            assert.equal(killWindowsTreeNow(pid), false);
        }
        assert.deepEqual(calls, []);
        assert.equal(await killWindowsTree(987654), true);
        assert.equal(killWindowsTreeNow(987654), true);
        const expected = ['D:\\Win\\System32\\taskkill.exe', ['/PID', '987654', '/T', '/F'], false];
        assert.deepEqual(calls, [expected, expected]);
    } finally {
        if (SystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = SystemRoot;
        mock.restoreAll();
        syncBuiltinESMExports();
    }
});
