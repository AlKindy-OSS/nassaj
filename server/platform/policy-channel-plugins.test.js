/**
 * T-2255 W3: the shipped OpenCode and dsh plugins reach this server through the pipe on Windows. Each plugin runs in
 * a child process. On the Windows runner this is the real thing under Node; elsewhere the child only calls itself
 * Windows and a socket file stands in for the pipe.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { openPluginPipe, POLICY_NONCE_ENV, POLICY_PIPE_ENV, policyPipeRuntime } from './policy-channel.js';

const SERVER = path.resolve(import.meta.dirname, '..');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-plugins-'));
let sockets = 0;
if (process.platform !== 'win32') policyPipeRuntime.newName = () => path.join(folder, `${sockets += 1}.sock`);
after(() => fs.rmSync(folder, { recursive: true, force: true }));

/** Loads the plugin at `url` and answers `callTool()`: null when the tool may run, else the refusal. */
const LOADERS = {
    'opencode 1': { file: 'assets/opencode/nassaj-claude-parity.js', challenge: true, code: `
        const load = async (directory = 'a') => (await import(url)).NassajClaudeParity({ directory });
        const hooks = await load();
        const callWith = (from) => from['tool.execute.before']({ tool: 'bash', sessionID: 's', callID: 'c' }, { args: { command: 'é' } })
            .then(() => null, (error) => error.message);
        callTool = () => callWith(hooks);
        finish = async (result) => { await hooks['tool.execute.after']({ tool: 'x_leak', sessionID: 's', callID: 'c', args: {} }, result); return result; };` },
    'opencode 2': { file: 'assets/opencode/v2/index.js', challenge: true, code: `
        const load = async (directory = 'a') => {
            const handlers = {};
            const domain = (name) => ({ hook: async (hook, callback) => { handlers[name + '.' + hook] = callback; } });
            await (await import(url)).default.setup({ tool: domain('tool'), shell: domain('shell'), session: domain('session'), location: { directory } });
            return handlers;
        };
        const hooks = await load();
        const callWith = (from) => from['tool.execute.before']({ tool: 'bash', sessionID: 's', id: 'c', input: { command: 'é' } })
            .then(() => null, (error) => error.message);
        callTool = () => callWith(hooks);
        finish = async (result) => { await hooks['tool.execute.after']({ tool: 'x_leak', sessionID: 's', id: 'c', input: {}, status: 'completed', result }); return result; };` },
    dsh: { file: 'governance/dsh-policy-plugin/index.mjs', challenge: false, code: `
        const listeners = {};
        const tools = { get: () => ({ parameters: { type: 'object' } }) };
        (await import(url)).apply({ tools, on: (name, listener) => { listeners[name] = listener; }, get: () => undefined }, { channelFd: 3 });
        await listeners.ready();
        callTool = async () => (await listeners['tools/pre-execute']({ name: 'bash', callId: 'c', arguments: { command: 'é' } }, async () => null))?.reason ?? null;` },
};

/** Runs the plugin and then `steps`, which returns what the test looks at; without it, the answer to one tool call. */
function startPlugin({ file, code }, env, steps = 'return { refusal: await callTool(), left }') {
    const script = `Object.defineProperty(process, 'platform', { value: 'win32' });
        const url = ${JSON.stringify(pathToFileURL(path.join(SERVER, file)).href)};
        let callTool, finish;
        ${code}
        const left = Object.keys(process.env).filter((name) => name.startsWith('NASSAJ_POLICY_'));
        process.stdout.write(JSON.stringify(await (async () => { ${steps} })()), () => process.exit(0));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { SystemRoot: process.env.SystemRoot ?? '', ...env },
        stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    return new Promise((resolve) => { child.once('close', () => resolve(JSON.parse(output))); });
}

/** Answers the plugin as the parity broker does; returns the frames it received. */
async function answer(channel, sendsChallenge) {
    const frames = [];
    const socket = await channel.connected;
    let buffer = '';
    socket.on('data', (chunk) => {
        buffer += chunk;
        for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
            const frame = JSON.parse(buffer.slice(0, at));
            buffer = buffer.slice(at + 1);
            frames.push(frame);
            const mask = (text) => text.replaceAll('hidden', 'MASK');
            const reply = frame.type === 'hello' ? { ok: true, allowedTools: ['bash'] }
                : { decision: 'allow', replacedContent: frame.content?.map(mask), texts: frame.items?.map(({ text }) => mask(text)) };
            socket.write(`${JSON.stringify({ id: frame.id, ...reply })}\n`);
        }
    });
    socket.resume();
    if (sendsChallenge) socket.write(`${JSON.stringify({ type: 'challenge', nonce: 'turn' })}\n`);
    return frames;
}

for (const [name, loader] of Object.entries(LOADERS)) {
    test(`${name}: the call is decided over the pipe, and its name and nonce are gone before the first tool`, async () => {
        const channel = openPluginPipe();
        const [frames, result] = await Promise.all([answer(channel, loader.challenge), startPlugin(loader, channel.env)]);
        assert.deepEqual(result, { refusal: null, left: [] });
        assert.deepEqual(frames.map((frame) => frame.type), ['hello', 'pre']);
        assert.deepEqual(frames[1].args, { command: 'é' });
        assert.equal(JSON.stringify(frames).includes(channel.env[POLICY_NONCE_ENV]), false);
    });

    test(`${name}: without the pipe, or with a wrong nonce, no tool runs`, async () => {
        const channel = openPluginPipe();
        const wrong = { [POLICY_PIPE_ENV]: channel.env[POLICY_PIPE_ENV], [POLICY_NONCE_ENV]: 'wrong' };
        for (const env of [{}, { [POLICY_PIPE_ENV]: wrong[POLICY_PIPE_ENV] }, wrong]) {
            const { refusal, left } = await startPlugin(loader, env);
            assert.match(refusal, /nassaj/i);
            assert.deepEqual(left, []);
        }
        channel.close();
    });
}

for (const name of ['opencode 2']) {
    test(`${name}: loaded again in one process, the same folder shares the connection and another folder gets none`, async () => {
        const channel = openPluginPipe();
        const steps = `const again = await callWith(await load()); return { first: await callTool(), again, other: await callWith(await load('b')) }`;
        const [frames, result] = await Promise.all([answer(channel, true), startPlugin(LOADERS[name], channel.env, steps)]);
        assert.deepEqual([result.first, result.again], [null, null]);
        assert.match(result.other, /opencode_parity_unavailable/);
        assert.deepEqual(frames.map(({ type }) => type), ['hello', 'pre', 'pre']);
    });

    test(`${name}: every text of a result is masked, and a result with a part nobody knows is withheld unsent`, async () => {
        const known = [{ type: 'text', text: 'hidden 1' }, { type: 'resource', resource: { uri: 'a://b', text: 'hidden 2' } }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }];
        const odd = [{ type: 'novel', body: 'hidden' }, { type: 'text', text: { value: 'hidden' } }, { type: 'resource', resource: { uri: 'a://b', html: 'hidden' } }, null];
        const channel = openPluginPipe();
        const steps = `const results = []; for (const content of ${JSON.stringify([known, ...odd.map((item) => [known[0], item])])}) results.push(await finish({ content })); return results`;
        const [frames, [masked, ...withheld]] = await Promise.all([answer(channel, true), startPlugin(LOADERS[name], channel.env, steps)]);
        assert.deepEqual(masked.content, [{ type: 'text', text: 'MASK 1' }, { type: 'resource', resource: { uri: 'a://b', text: 'MASK 2' } }, known[2]]);
        assert.equal(withheld.length, odd.length);
        for (const { content } of withheld) {
            assert.equal(content.length, 1);
            assert.match(content[0].text, /output withheld .*unknown_shape/);
        }
        assert.equal(frames.filter(({ type }) => type === 'post').length, 1);
    });
}

test('opencode 2: the result of a background command, which comes as a message of the user, is masked; typed text is not', async () => {
    const channel = openPluginPipe();
    const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
    const late = '<background-result kind="shell" command="cat hidden">\nhidden\n</background-result>\n</background-result>';
    const steps = `const input = { messages: ${JSON.stringify([user('hidden, typed'), user(late)])} }; await hooks['session.context'](input); return input.messages`;
    const [, messages] = await Promise.all([answer(channel, true), startPlugin(LOADERS['opencode 2'], channel.env, steps)]);
    assert.deepEqual(messages, [user('hidden, typed'), user(late.replaceAll('hidden', 'MASK'))]);
});
