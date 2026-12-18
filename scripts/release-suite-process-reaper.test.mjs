// release-suite-process-reaper.test.mjs — S1 acceptance (B-2060 follow-up): a release
// or green-worker suite that leaves a process behind (a real PM2 God daemon, or any
// process whose cwd lies in the suite's temp root) is reaped after the suite, also
// when the suite fails, and the log says how many. Nothing outside that root is touched.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { TEST_RELEASE_NODE } from './fixtures/release-node-fixture.mjs';
import path from 'node:path';
import test from 'node:test';

import { runTestSuites } from './lib/release-orchestrator-phases.mjs';
import { makeShortSocketDir } from './lib/short-socket-dir.mjs';
import { findProcessesUnder, reapProcessesUnder } from './lib/test-process-reaper.mjs';

const PM2_BIN = path.resolve(import.meta.dirname, '../node_modules/pm2/bin/pm2');

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Wait (up to 3 s) until `pid` is gone; a killed child may linger a moment as a zombie. */
async function gone(pid) {
    for (let waited = 0; waited < 3000 && alive(pid); waited += 25) await new Promise(r => setTimeout(r, 25));
    return !alive(pid);
}

function scratch(t) {
    const dir = mkdtempSync(path.join(process.env.TMPDIR || '/var/tmp', 'suite-reaper-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** pids of PM2 God daemons whose PM2_HOME (in their title) lies under `root`. */
function godDaemonsUnder(root) {
    return findProcessesUnder(root).filter(entry => entry.reason === 'pm2-home').map(entry => entry.pid);
}

/** Start a real PM2 daemon with PM2_HOME under `tmpdir` and leave it running, as a leaky test does. */
function leaveRealPm2Daemon(tmpdir) {
    const home = path.join(tmpdir, 'case-home-x');
    mkdirSync(home, { recursive: true });
    const result = spawnSync(process.execPath, [PM2_BIN, 'ping'], { cwd: home, encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, HOME: home, PM2_HOME: path.join(home, '.pm2') } });
    assert.equal(result.status, 0, result.stderr);
}

/** Leave a plain process whose cwd is `cwd`, detached like a daemon. */
function leaveSleeper(cwd) {
    const child = spawn('sleep', ['300'], { cwd, detached: true, stdio: 'ignore' });
    child.unref();
    return child.pid;
}

/** A runTestSuites ctx whose one suite run leaves processes in the TMPDIR it is given. */
function leakyCtx({ worktreeRoot, status = 0, leave }) {
    const lines = [];
    const ctx = {
        releaseNode: TEST_RELEASE_NODE,
        paths: { worktreeRoot },
        runner: {
            log: line => lines.push(line),
            gitCapture: () => '',
            async exec(command, args, options) {
                leave(options.env.TMPDIR);
                return { status, stdout: status ? 'not ok 1 - leaky\n' : 'ok 1 - leaky\n', stderr: '' };
            },
        },
    };
    return { ctx, lines };
}

/**
 * Point the suite's base TMPDIR (runTestSuites reads process.env) at a dir short enough that
 * the PM2 daemon's sockets under <nsuite-*>/case-home-x/.pm2 fit in sun_path; a deep runner
 * TMPDIR (a frozen green tree) overflows it and PM2 fails with connect EINVAL.
 */
function shortSuiteTmpdir(t) {
    const dir = makeShortSocketDir('nsr-', 'nsuite-XXXXXX/case-home-x/.pm2/interactor.sock');
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    t.after(() => {
        if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
        rmSync(dir, { recursive: true, force: true });
    });
}

test('a suite that leaves a real PM2 daemon and a stray process: both reaped after it, and logged', async (t) => {
    const root = scratch(t);
    shortSuiteTmpdir(t);
    const worktreeRoot = path.join(root, 'frozen');
    mkdirSync(worktreeRoot);
    let suiteTmp = null;
    let sleeper = null;
    const { ctx, lines } = leakyCtx({ worktreeRoot, leave: (tmpdir) => {
        suiteTmp = tmpdir;
        leaveRealPm2Daemon(tmpdir);
        sleeper = leaveSleeper(tmpdir);
    } });
    t.after(() => { if (sleeper && alive(sleeper)) process.kill(sleeper, 'SIGKILL'); });
    await runTestSuites(ctx, { suites: ['test:scripts'] });
    assert.ok(suiteTmp, 'the suite runs with a TMPDIR of its own');
    assert.equal(await gone(sleeper), true, 'the stray process is gone');
    assert.deepEqual(godDaemonsUnder(suiteTmp), [], 'no PM2 daemon is left under the suite temp root');
    assert.deepEqual(findProcessesUnder(suiteTmp), [], 'nothing is left under the suite temp root');
    assert.ok(lines.some(line => /test:scripts.*reaped 2 process\(es\)/.test(line)), lines.join('\n'));
    assert.equal(existsSync(suiteTmp), false, 'the suite temp root is removed');
});

test('a failing suite is reaped too', async (t) => {
    const root = scratch(t);
    const worktreeRoot = path.join(root, 'frozen');
    mkdirSync(worktreeRoot);
    const pids = [];
    const { ctx, lines } = leakyCtx({ worktreeRoot, status: 1, leave: tmpdir => pids.push(leaveSleeper(tmpdir)) });
    t.after(() => { for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL'); });
    await assert.rejects(() => runTestSuites(ctx, { suites: ['test:src'] }));
    assert.ok(pids.length >= 1);
    for (const pid of pids) assert.equal(await gone(pid), true, 'every process the failing suite left is gone');
    assert.ok(lines.some(line => /reaped 1 process\(es\)/.test(line)), lines.join('\n'));
});

test('the reaper never touches a process outside the root, and refuses a shallow root', async (t) => {
    const root = scratch(t);
    const inside = path.join(root, 'inside');
    const outside = path.join(root, 'outside');
    mkdirSync(inside);
    mkdirSync(outside);
    const keep = leaveSleeper(outside);
    t.after(() => { if (alive(keep)) process.kill(keep, 'SIGKILL'); });
    const doomed = leaveSleeper(inside);
    const reaped = reapProcessesUnder(inside);
    assert.deepEqual(reaped.map(entry => entry.pid), [doomed]);
    assert.equal(await gone(doomed), true);
    assert.equal(alive(keep), true, 'a process outside the root survives');
    // A sibling whose name only starts with the root's name is outside it too.
    const sibling = `${inside}-sibling`;
    mkdirSync(sibling);
    const near = leaveSleeper(sibling);
    t.after(() => { if (alive(near)) process.kill(near, 'SIGKILL'); });
    assert.deepEqual(reapProcessesUnder(inside), []);
    assert.equal(alive(near), true);
    for (const bad of ['/', '/var', 'relative/dir', '']) assert.throws(() => reapProcessesUnder(bad), /root/);
});
