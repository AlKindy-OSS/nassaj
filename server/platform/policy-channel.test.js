/**
 * T-2255 W3: the pipe a harness asks this server through on Windows. On the Windows runner these tests use a
 * real named pipe; elsewhere a socket file stands in for it.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
    openHookPipe, openPluginPipe, pipeSpawnOptions, POLICY_NONCE_ENV, POLICY_PIPE_ENV, policyPipeRuntime,
} from './policy-channel.js';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-pipe-'));
const originalName = policyPipeRuntime.newName;
let sockets = 0;
if (process.platform !== 'win32') policyPipeRuntime.newName = () => path.join(folder, `${sockets += 1}.sock`);
after(() => fs.rmSync(folder, { recursive: true, force: true }));

const nameOf = (channel) => channel.env[POLICY_PIPE_ENV];
const hello = (nonce) => `${JSON.stringify({ type: 'hello', nonce })}\n`;
const rightHello = (channel) => hello(channel.env[POLICY_NONCE_ENV]);

/** The answer of `work`, or a failure that says so instead of a hanging test. */
function endsSoon(work) {
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('not ended after 3 s')), 3000); });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Connects, sends `text`, and reports the bytes received until the other end closes. */
async function tryClient(channel, text) {
    const socket = net.connect(nameOf(channel));
    let received = '';
    socket.on('data', (chunk) => { received += chunk; });
    socket.on('error', () => {});
    if (text) socket.write(text);
    await endsSoon(new Promise((resolve) => { socket.once('close', resolve); }));
    return received;
}

test('the name cannot be guessed and never repeats', () => {
    const names = new Set(Array.from({ length: 50 }, originalName));
    assert.equal(names.size, 50);
    for (const name of names) assert.match(name, /^\\\\\.\\pipe\\nassaj-policy-[0-9a-f]{48}$/);
});

test('plugin mode: wrong hellos get no answer and do not use up the one place', async () => {
    const channel = openPluginPipe();
    const wrong = [hello('wrong'), hello('0'.repeat(64)), '{"type":"hello"}\n', 'not json\n', 'null\n',
        `${JSON.stringify({ type: 'other', nonce: channel.env[POLICY_NONCE_ENV] })}\n`];
    for (const text of wrong) assert.equal(await tryClient(channel, text), '', text);
    const client = net.connect(nameOf(channel));
    client.write(rightHello(channel));
    const server = await channel.connected;
    server.resume();
    server.write('question\n');
    assert.equal(String((await once(client, 'data'))[0]), 'question\n');
    client.destroy();
});

test('plugin mode: at the first accepted hello every waiting connection is dropped, and nobody new gets in', async () => {
    const channel = openPluginPipe();
    const silent = tryClient(channel, '');
    const late = net.connect(nameOf(channel));
    const lateBytes = [];
    late.on('data', (chunk) => lateBytes.push(chunk));
    late.on('error', () => {});
    const lateClosed = new Promise((resolve) => { late.once('close', resolve); });
    await once(late, 'connect');
    const client = net.connect(nameOf(channel));
    client.write(rightHello(channel));
    const server = await channel.connected;
    const frames = [];
    server.on('data', (chunk) => frames.push(chunk));
    server.resume();
    late.write(`${rightHello(channel)}from the late one\n`);
    assert.equal(await endsSoon(silent), '');
    await endsSoon(lateClosed);
    assert.deepEqual(lateBytes, []);
    // Opened as a file, because net.connect waits up to 30 s in libuv for a pipe that is still in use but has no free place.
    assert.throws(() => fs.closeSync(fs.openSync(nameOf(channel), 'r+')), { code: process.platform === 'win32' ? 'EBUSY' : 'ENOENT' });
    client.write('from the accepted one\n');
    await endsSoon(once(server, 'data'));
    assert.equal(frames.join(''), 'from the accepted one\n');
    client.destroy();
});

test('what the client sends with its hello, and 4 MiB of text, arrive whole', async () => {
    const channel = openPluginPipe();
    const text = 'é'.repeat(4 * 1024 * 1024);
    const client = net.connect(nameOf(channel));
    client.write(`${rightHello(channel)}first\n`);
    client.end(text);
    const server = await channel.connected;
    let received = '';
    server.on('data', (chunk) => { received += chunk; });
    server.resume();
    await once(server, 'end');
    assert.equal(received === `first\n${text}`, true);
});

test('a hello that is too long or too late is closed', async () => {
    const channel = openPluginPipe({ bytes: 200, ms: 150 });
    assert.equal(await tryClient(channel, 'x'.repeat(300)), '');
    assert.equal(await tryClient(channel, `${' '.repeat(200)}${rightHello(channel)}`), '');
    const started = performance.now();
    assert.equal(await tryClient(channel, '{"type":'), '');
    assert.ok(performance.now() - started >= 140);
    channel.close();
    await assert.rejects(once(net.connect(nameOf(channel)), 'connect'));
});

test('hook mode: every call has its own connection and its own hello, until the run ends', async () => {
    const calls = [];
    const channel = openHookPipe((socket) => {
        socket.on('data', (chunk) => { calls.push(String(chunk)); socket.end(`answer ${chunk}`); });
        socket.resume();
    });
    const answers = await Promise.all(['a', 'b', 'c'].map((name) => tryClient(channel, `${rightHello(channel)}${name}\n`)));
    assert.deepEqual(answers, ['answer a\n', 'answer b\n', 'answer c\n']);
    assert.equal(await tryClient(channel, `${hello('wrong')}d\n`), '');
    assert.equal(calls.length, 3);
    channel.close();
    await assert.rejects(once(net.connect(nameOf(channel)), 'connect'));
});

test('a pipe that cannot open accepts nobody and does not end the server', async () => {
    const { newName } = policyPipeRuntime;
    const taken = openPluginPipe();
    policyPipeRuntime.newName = () => nameOf(taken);
    try {
        const second = openPluginPipe();
        await delay(50);
        second.close();
    } finally {
        policyPipeRuntime.newName = newName;
        taken.close();
    }
});

test('the harness is started with the pipe instead of fd 3; without a pipe its options are untouched', () => {
    const options = { cwd: 'x', env: { A: '1' }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true };
    assert.equal(pipeSpawnOptions(options, null), options);
    const channel = openPluginPipe();
    channel.close();
    assert.deepEqual(pipeSpawnOptions(options, channel), {
        cwd: 'x', env: { A: '1', ...channel.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: false, windowsHide: true,
    });
});
