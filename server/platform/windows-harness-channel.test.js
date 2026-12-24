/**
 * T-2255 W3: one OpenCode turn as the server starts it on Windows, with the shipped plugin in a stand-in for
 * `opencode run`. The prompt leaves the server only after the plugin's hello came through the pipe. Windows is
 * simulated; the pipe itself is proven on the Windows runner by the other tests of this folder.
 */
// FIRST import: HOME becomes a sandbox before anything reads it.
import { SANDBOX_HOME } from '../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { after, before, mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { fixtureLaunch } from '../modules/providers/list/opencode/adapter/__tests__/single-child.js';
import { spawnOpenCodeServe } from '../modules/providers/list/opencode/adapter/gen2/serve.js';
import { ensureParityPluginDir, parityRoot } from '../modules/providers/list/opencode/opencode-parity-launch.js';
import { endChild } from '../modules/providers/list/dsh/dsh-acp-runtime.js';
import { resolveHarnessBinary } from '../shared/harness-binaries.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';
import { policyPipeRuntime } from './policy-channel.js';

const folder = fs.mkdtempSync(path.join(SANDBOX_HOME, 'pipe-turn-'));
const killed = [];
let taskkillWorks = true;

before(() => {
    let sockets = 0;
    policyPipeRuntime.newName = () => path.join(folder, `${sockets += 1}.sock`);
    // taskkill does not exist here, so the kill it would do is done by its arguments.
    mock.method(childProcess, 'execFile', (file, args, options, done) => {
        if (path.win32.basename(file) === 'powershell.exe' && args.at(-1).includes('Get-Process -Id')) {
            done(null, '133784321234567890');
            return;
        }
        killed.push([path.win32.basename(file), ...args]);
        if (!taskkillWorks) { done(new Error('taskkill failed')); return; }
        process.kill(Number(args[1]), 'SIGKILL');
        done(null);
    });
    syncBuiltinESMExports();
});
after(() => { mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(folder, { recursive: true, force: true }); });

/** `opencode run`: loads the plugin named by argv[2] (or none) and writes the prompt it reads to argv[3]. */
const FAKE_RUN = `Object.defineProperty(process, 'platform', { value: 'win32' });
    const [pluginUrl, promptFile] = process.argv.slice(1);
    if (pluginUrl !== 'none') await (await import(pluginUrl)).NassajClaudeParity({});
    let prompt = '';
    process.stdin.on('data', (chunk) => { prompt += chunk; });
    process.stdin.on('end', async () => { (await import('node:fs')).writeFileSync(promptFile, prompt); process.exit(0); });`;

async function runTurn(pluginUrl, pluginDigest) {
    const promptFile = path.join(folder, `prompt-${Math.random()}`);
    const spawned = [];
    const prepared = fixtureLaunch.prepareParityTurn({ mirrorHome: folder, sessionId: null, cwd: folder,
        createEngine: () => ({ decideTool: async () => ({ decision: 'deny' }), userPromptSubmit: async () => ({ blocked: false }) }) });
    const { process: child, parityTurn } = fixtureLaunch.spawnTurn({
        spawn: (file, args, options) => { spawned.push(options); return spawn(file, args, options); },
        binary: process.execPath, args: ['--input-type=module', '-e', FAKE_RUN, pluginUrl, promptFile], cwd: folder, env: {}, prepared,
        turn: { pluginDigest, prompt: 'the prompt', userText: 'the prompt', userId: null, writer: null, timeoutMs: 3000 },
    });
    const closed = new Promise((resolve) => { child.once('close', resolve); });
    const outcome = await parityTurn.released;
    await closed;
    await parityTurn.finish(0);
    return { outcome, options: spawned[0], prompt: fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf8') : null };
}

test('the prompt is sent once the shipped plugin said hello through the pipe', async () => {
    const plugin = ensureParityPluginDir(path.join(folder, 'plugins'));
    const { outcome, options, prompt } = await onSimulatedWindows(() => runTurn(pathToFileURL(plugin.file).href, plugin.hash));
    assert.deepEqual(outcome, { ok: true });
    assert.equal(prompt, 'the prompt');
    assert.equal(options.stdio.length, 3);
    assert.equal(options.detached, false);
});

test('no plugin, or another plugin: nothing is sent and the whole tree is ended', async () => {
    const plugin = ensureParityPluginDir(path.join(folder, 'plugins'));
    for (const [url, digest] of [['none', plugin.hash], [pathToFileURL(plugin.file).href, 'another digest']]) {
        killed.length = 0;
        const { outcome, prompt } = await onSimulatedWindows(() => runTurn(url, digest));
        assert.equal(outcome.ok, false);
        assert.equal(prompt, null);
        assert.deepEqual([killed[0][0], killed[0][1], ...killed[0].slice(3)], ['taskkill.exe', '/PID', '/T', '/F']);
    }
});

test('OpenCode: a failed taskkill still ends the child', async () => {
    taskkillWorks = false;
    try {
        const { outcome, prompt } = await onSimulatedWindows(() => runTurn('none', 'digest'));
        assert.deepEqual([outcome.ok, prompt], [false, null]);
    } finally { taskkillWorks = true; }
});

test('OpenCode 2: the record of its server goes only after that server exited', async () => {
    taskkillWorks = false;
    try {
        await onSimulatedWindows(async () => {
            let child;
            const serve = spawnOpenCodeServe({ binary: 'opencode', cwd: folder, env: {}, spawn: (file, args, options) => {
                child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
                return child;
            } });
            const record = path.join(parityRoot(), 'serve-pids', `${child.pid}.json`);
            const kill = child.kill.bind(child);
            let attempts = 0;
            child.kill = () => { attempts += 1; child.emit('error', new Error('EPERM')); return false; };
            await serve.stop();
            try {
                assert.equal(attempts, 1);
                assert.equal(fs.existsSync(record), true);
                const { serve: identity, owner } = JSON.parse(fs.readFileSync(record, 'utf8'));
                assert.deepEqual([identity.pid, owner.pid], [child.pid, process.pid]);
            } finally {
                const exited = new Promise((resolve) => { child.once('exit', resolve); });
                kill('SIGKILL');
                await exited;
            }
            assert.equal(fs.existsSync(record), false);
        });
    } finally { taskkillWorks = true; }
});

test('dsh: a failed taskkill still ends the child, and a child that cannot be ended is not waited for', async () => {
    taskkillWorks = false;
    try {
        await onSimulatedWindows(async () => {
            const start = () => {
                const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['pipe', 'ignore', 'ignore'] });
                return { child, exited: new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); }) };
            };
            assert.deepEqual(await endChild(start(), 50), { code: null, signal: 'SIGKILL' });
            const stuck = start();
            const kill = stuck.child.kill.bind(stuck.child);
            stuck.child.kill = () => false;
            const { code, error } = await endChild(stuck, 50, 300);
            kill('SIGKILL');
            assert.equal(code, null);
            assert.match(error.message, /did not end/);
        });
    } finally { taskkillWorks = true; }
});

test('a missing program is refused by name on Windows, and Linux keeps its own message', async () => {
    for (const id of ['opencode', 'dsh', 'codex']) {
        await onSimulatedWindows(() => assert.throws(() => resolveHarnessBinary(id), { code: 'HARNESS_BINARY_UNRESOLVED', reason: 'not-installed' }, id));
    }
    assert.throws(() => resolveHarnessBinary('opencode'), /not found at ~\/\.opencode\/bin\/opencode/);
});
