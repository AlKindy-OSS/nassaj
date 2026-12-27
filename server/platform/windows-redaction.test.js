/**
 * T-2255 (ADR-276 D7): Claude's results are checked on Windows by callbacks of the server. The bundle and its
 * hook are the real ones, in the throwaway home of the runner; only the platform is simulated. A real Claude
 * on a real Windows is proven by desktop/windows-redaction.test.mjs.
 */
import '../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { auditLogDb, getConnection, initializeDatabase, modelRedactionDb, userDb } from '../modules/database/index.js';
import { getClaudeHookDriftForUser, resetClaudeHookDriftForTests } from '../services/model-redaction/claude-hook-drift.js';
import {
    isClaudeRedactionRefusal, prepareClaudeRedaction, readRedactionPolicy,
} from '../services/model-redaction/claude-redaction-gate.js';
import { defaultRedactionDir, ensureHostKey } from '../services/model-redaction/host-fingerprint-set.js';
import { getKnownValueService, startModelRedactionBundle } from '../services/model-redaction/known-value-runtime.js';
import { buildSwitchRecord } from '../services/model-redaction/model-redaction-switch.js';
import { MARKER_RE } from '../services/model-redaction/model-write-guard.js';
import { ensureRedactionBundle, stopRedactionBundleDeployForTests } from '../services/model-redaction/redaction-bundle-deploy.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';
import {
    guardToolCall, redactToolResult, windowsRedactionCallbacks,
} from './windows-redaction.js';

await initializeDatabase();
if (!userDb.getUserById(1)) userDb.createUser('member-1', 'hash', 'user');
startModelRedactionBundle();
getKnownValueService().refresh('test');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 't2255-redaction-'));
after(() => {
    stopRedactionBundleDeployForTests();
    fs.rmSync(folder, { recursive: true, force: true });
});
const shapes = await import(pathToFileURL(path.join(ensureRedactionBundle().dir, 'claude-shapes.js')).href);

const secret = `ghp_${crypto.randomBytes(18).toString('hex')}`;
const LINE = `TOKEN=${secret}`;
const blocks = (text) => [{ type: 'text', text }];
/** What each tool answers when `text` is its content. */
const RESPONSES = {
    Bash: (text) => ({ stdout: text, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }),
    PowerShell: (text) => ({ stdout: '', stderr: text, interrupted: false, isImage: false }),
    Read: (text) => ({ type: 'text', file: { filePath: 'C:\\work\\a.env', content: text, numLines: 1, startLine: 1, totalLines: 1 } }),
    WebFetch: (text) => ({ bytes: 1, code: 200, codeText: 'OK', result: text, durationMs: 1, url: 'http://a.invalid/' }),
    Grep: (text) => ({ mode: 'content', numFiles: 0, filenames: [], content: text, numLines: 1 }),
    Glob: (text) => ({ filenames: [text], durationMs: 1, numFiles: 1, truncated: false }),
    ReadMcpResourceTool: (text) => ({ contents: [{ uri: 'a://b', mimeType: 'text/plain', text }] }),
    Agent: (text) => ({ status: 'completed', prompt: 'p', agentId: 'a1', content: blocks(text) }),
    Task: (text) => ({ status: 'completed', prompt: 'p', agentId: 'a1', content: blocks(text) }),
    mcp__server__tool: blocks,
};
const TOOLS = Object.keys(RESPONSES);
const INPUT = { file_path: 'C:\\work\\a.env', command: 'type a.env', url: 'http://a.invalid/', uri: 'a://b' };
const call = (tool, response) => ({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: INPUT, tool_response: response });
const updated = (answer) => answer.hookSpecificOutput?.updatedToolOutput;
const adapterOf = (tool) => shapes.adapterFor(tool === 'PowerShell' ? 'Bash' : tool);

/** A hook that runs `code` instead of the real one. */
function engine(code) {
    const file = path.join(folder, `${crypto.randomUUID()}.mjs`);
    fs.writeFileSync(file, code);
    return file;
}

/** `answer` replaces the result by one Claude accepts for this tool, which says `code` and holds no secret. */
function assertWithheld(tool, answer, code) {
    const output = updated(answer);
    assert.equal(answer.hookSpecificOutput?.hookEventName, 'PostToolUse');
    assert.equal(adapterOf(tool).check(output), shapes.SHAPE.OK, `${tool}: Claude would drop ${JSON.stringify(output)}`);
    assert.ok(!JSON.stringify(answer).includes(secret), `${tool} kept the raw value`);
    assert.ok(JSON.stringify(output).includes(`(${code})`), `${tool}: ${JSON.stringify(output)}`);
}

describe('T-2255: a finished tool call', () => {
    for (const tool of TOOLS) {
        test(`${tool}: a clean result passes, a secret comes back masked in the same shape`, async () => {
            assert.deepEqual(await redactToolResult(call(tool, RESPONSES[tool]('nothing to hide'))), {});
            const raw = RESPONSES[tool](LINE);
            const output = updated(await redactToolResult(call(tool, raw)));
            const text = JSON.stringify(output);
            assert.ok(!text.includes(secret));
            assert.match(text, MARKER_RE);
            assert.deepEqual(Object.keys(output), Object.keys(raw));
        });
    }

    test('any engine failure withholds the result of every tool', async () => {
        const broken = engine('process.exit(1)');
        for (const tool of TOOLS) {
            assertWithheld(tool, await redactToolResult(call(tool, RESPONSES[tool](LINE)), { hookFile: broken }), 'engine_failed');
        }
    });

    test('a result of an unknown shape is withheld for every tool', async () => {
        for (const tool of TOOLS) {
            const response = tool === 'mcp__server__tool' ? null : { surprise: LINE };
            assertWithheld(tool, await redactToolResult(call(tool, response)), 'unknown_shape');
        }
    });

    test('a sub-agent started in the background keeps what Claude needs to follow it', async () => {
        const launch = { isAsync: true, status: 'async_launched', agentId: 'a1', description: 'd', prompt: 'p', outputFile: 'C:\\out' };
        const output = updated(await redactToolResult(call('Agent', { ...launch, surprise: LINE })));
        assert.deepEqual(output, launch);
    });

    test('images pass, as on every platform; a tool no adapter knows is left alone', async () => {
        assert.deepEqual(await redactToolResult(call('Bash', { stdout: 'data', stderr: '', isImage: true })), {});
        assert.deepEqual(await redactToolResult(call('TodoWrite', { any: 1 })), {});
    });

    test('an engine that hangs is killed at the deadline', async () => {
        const pidFile = path.join(folder, 'pid');
        const hanging = engine(`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
        assertWithheld('Read', await redactToolResult(call('Read', RESPONSES.Read(LINE)), { hookFile: hanging, killAfterMs: 1500 }), 'deadline');
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        for (let tries = 0; tries < 50 && fs.existsSync(`/proc/${pid}/stat`); tries += 1) await new Promise((r) => { setTimeout(r, 20); });
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    });

    test('an answer without end is cut off', async () => {
        const endless = engine("const chunk = 'x'.repeat(1 << 20); const more = () => { while (process.stdout.write(chunk)); }; process.stdout.on('drain', more); more();");
        assertWithheld('Bash', await redactToolResult(call('Bash', RESPONSES.Bash(LINE)), { hookFile: endless, killAfterMs: 20_000 }), 'oversize');
    });

    test('an answer that is not one of the hook, or has another shape, is withheld', async () => {
        const token = 'nassaj-model-redact:ok:v1';
        const wrongShape = JSON.stringify(shapes.replacementOutput({ text: secret }));
        for (const answer of ['', secret, `${token}{`, `${token}{}`, token + wrongShape]) {
            const hookFile = engine(`process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(answer)}));`);
            assertWithheld('Bash', await redactToolResult(call('Bash', RESPONSES.Bash(LINE)), { hookFile }), 'engine_failed');
        }
    });

    test('an engine that never reads a large input withholds and does not crash the server', async () => {
        const large = RESPONSES.Read(`${LINE}\n${'a'.repeat(2 * 1024 * 1024)}`);
        assertWithheld('Read', await redactToolResult(call('Read', large), { hookFile: engine('process.exit(0)') }), 'engine_failed');
    });
});

describe('T-2255: the callbacks of a run', () => {
    test('they cover the tools of the hook entries, block when they fail, and note the prompt', async () => {
        const { hooks, hasRun } = windowsRedactionCallbacks();
        const matches = (event, tool) => hooks[event].some(({ matcher }) => new RegExp(`^(?:${matcher})$`).test(tool));
        for (const tool of TOOLS) assert.ok(matches('PreToolUse', tool) && matches('PostToolUse', tool), tool);
        for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Monitor']) assert.ok(matches('PreToolUse', tool), tool);
        assert.equal(hooks.PreToolUse[0].onFailure, 'block');
        for (const entry of ensureRedactionBundle().entries) {
            const { matcher } = entry.group ?? entry;
            for (const tool of String(matcher ?? '').split('|').filter((name) => /^\w+$/.test(name))) {
                assert.ok(matches(entry.event ?? 'PreToolUse', tool), `the entries cover ${tool}`);
            }
        }
        assert.equal(hasRun(), false);
        assert.deepEqual(await hooks.UserPromptSubmit[0].hooks[0]({}), {});
        assert.equal(hasRun(), true);
    });

    test('a write to the protected folder is denied with the guard text, another write is not', async () => {
        const write = (file) => guardToolCall({ tool_name: 'Write', cwd: folder, tool_input: { file_path: file, content: 'a' } });
        const denied = await write(path.join(defaultRedactionDir(), 'x'));
        assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
        assert.match(denied.hookSpecificOutput.permissionDecisionReason, /not a human refusal/);
        assert.deepEqual(await write(path.join(folder, 'a.txt')), {});
    });
});

// Observe the SDK's actual writes, including frames queued just before a child is terminated.
function syntheticClaude(reply, frames, dispatched) {
    const cli = `
        const reply = JSON.parse(process.argv[1]);
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
            const { request, request_id } = JSON.parse(line);
            if (request?.subtype !== 'initialize' || reply === 'timeout') return;
            const result = reply === 'error' ? { subtype: 'error', error: 'synthetic failure' }
                : { subtype: 'success', response: reply };
            console.log(JSON.stringify({ type: 'control_response', response: { request_id, ...result } }));
        });`;
    const child = spawn(process.execPath, ['-e', cli, JSON.stringify(reply)], { cwd: folder, env: {} });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (line, ...rest) => {
        const frame = JSON.parse(line);
        frames.push(frame);
        if (frame.type === 'user') dispatched.resolve();
        return write(line, ...rest);
    };
    return child;
}

describe('T-2255: the check before Claude starts on Windows', () => {
    const start = ({ env = {}, ...windows } = {}) => onSimulatedWindows(() => prepareClaudeRedaction(
        { env: { ...process.env, ...env }, cwd: folder, userId: 1, sessionId: 's1' },
        { logger: { warn() {}, info() {} }, windows: { claudeInstalled: () => true, ...windows } },
    ));
    const refusedWith = (problem, reason) => (error) => {
        assert.ok(isClaudeRedactionRefusal(error), String(error.stack));
        assert.deepEqual([error.problems, error.reason], [[problem], reason]);
        // Claude did start and the message was sent when its callbacks do not run.
        assert.match(error.message, problem === 'callbacks_not_run' ? /Your message was sent/ : /Claude was not started/);
        assert.match(error.message, problem === 'callbacks_not_run' ? /أُرسلت رسالتك/ : /لم يبدأ Claude/);
        return true;
    };
    const refusals = () => auditLogDb.recent(100).filter(({ action }) => action === 'model_redaction_start_refused');
    const switchOff = () => modelRedactionDb.setSwitchRecord(
        buildSwitchRecord(ensureHostKey(defaultRedactionDir(os.homedir())), false, 1, Date.now()));

    beforeEach(() => {
        getConnection().prepare("DELETE FROM app_config WHERE key LIKE 'model_redaction.%'").run();
        getConnection().prepare('DELETE FROM audit_log').run();
        resetClaudeHookDriftForTests();
    });

    test('a working check gives the run its callbacks and no warning', async () => {
        const { warn, hooks, assertCallbacksRan, confirmHooks } = await start();
        await confirmHooks({ initializationResult: async () => ({ hook_on_failure_supported: true, hooks_applied: true }) });
        assert.equal(warn, false);
        assert.deepEqual(Object.keys(hooks), ['UserPromptSubmit', 'PreToolUse', 'PostToolUse']);
        assert.equal(typeof assertCallbacksRan, 'function');
        assert.equal(getClaudeHookDriftForUser(1).state, 'ok');
        assert.deepEqual(refusals(), []);
    });

    test('B-2273: missing method, malformed, rejected or late confirmation closes the query without consuming input', async () => {
        const supported = { hooks_applied: true, hook_on_failure_supported: true };
        const late = Promise.withResolvers();
        const replies = [undefined, async () => ({ ...supported, hooks_applied: 1 }),
            async () => ({ ...supported, hook_on_failure_supported: 'true' }),
            async () => { throw new Error('synthetic failure'); }, () => late.promise];
        for (const initializationResult of replies) {
            let closed = 0;
            const run = await start({ initializationTimeoutMs: 30 });
            const input = run.holdPrompt((async function* () { yield 'private'; })()).next();
            await assert.rejects(run.confirmHooks({ initializationResult, close: () => { closed++; } }),
                { code: 'claude_redaction_unavailable', reason: 'hooks_unconfirmed' });
            if (initializationResult === replies.at(-1)) late.resolve(supported);
            assert.equal((await input).done, true);
            assert.equal(closed, 1);
            assert.equal(getClaudeHookDriftForUser(1).state, 'drift');
        }
        assert.equal(refusals().length, replies.length);
        assert.doesNotMatch(JSON.stringify(refusals()), /private|synthetic failure/);
    });

    test('B-2273: an interrupt while waiting for confirmation ends the query without releasing the prompt', async () => {
        const gate = await start();
        const signal = new AbortController();
        let closed = 0;
        const query = { initializationResult: () => new Promise(() => {}), close: () => { closed++; } };
        const waiting = gate.confirmHooks(query, signal.signal);
        signal.abort();
        await assert.rejects(waiting, { name: 'AbortError' });
        assert.equal(closed, 1);
        assert.equal((await gate.holdPrompt(['private']).next()).done, true);
    });

    test('B-2273: the real SDK hands a synthetic CLI a blocking matcher and no user frame until both confirmations', { timeout: 15_000 }, async () => {
        switchOff();
        const { query } = await import('@anthropic-ai/claude-agent-sdk');
        const supported = { hook_on_failure_supported: true, hooks_applied: true };
        for (const reply of [{ hooks_applied: true }, { hook_on_failure_supported: true },
            { ...supported, hooks_applied: false }, 'error', 'timeout', supported]) {
            const gate = await start({ initializationTimeoutMs: reply === 'timeout' ? 200 : 5_000 });
            const frames = [];
            const dispatched = Promise.withResolvers();
            const abortController = new AbortController();
            async function* input() {
                yield { type: 'user', message: { role: 'user', content: 'synthetic text' } };
            }
            const run = query({ prompt: gate.holdPrompt(input()), options: {
                hooks: gate.hooks, env: { HOME: folder }, cwd: folder, abortController,
                spawnClaudeCodeProcess: () => syntheticClaude(reply, frames, dispatched),
            } });
            try {
                if (reply === supported) {
                    await gate.confirmHooks(run, abortController.signal);
                    await dispatched.promise;
                } else {
                    await assert.rejects(gate.confirmHooks(run, abortController.signal), { reason: 'hooks_unconfirmed' });
                }
                const init = frames.find((frame) => frame.request?.subtype === 'initialize');
                assert.equal(init.request.hooks.PreToolUse[0].onFailure, 'block');
                assert.ok(init.request.hooks.PostToolUse.length);
                assert.equal(JSON.stringify(init).includes('synthetic text'), false);
                assert.equal(frames.filter((frame) => frame.type === 'user').length, reply === supported ? 1 : 0);
            } finally {
                run.close();
            }
        }
    });

    test('a Claude that is not on this computer is refused as not found, not as outdated', async () => {
        await assert.rejects(start({ claudeInstalled: () => false }), refusedWith('claude_not_found', 'claude_not_found'));
        const before = process.env.CLAUDE_CLI_PATH;
        process.env.CLAUDE_CLI_PATH = path.join(folder, 'missing.exe');
        try {
            await assert.rejects(start({ claudeInstalled: undefined }), refusedWith('claude_not_found', 'claude_not_found'));
        } finally {
            if (before === undefined) delete process.env.CLAUDE_CLI_PATH;
            else process.env.CLAUDE_CLI_PATH = before;
        }
    });

    test('a check that does not mask is refused every time, never only warned about', async () => {
        for (const hookFile of [engine('process.exit(1)'), engine(`process.stdout.write('nassaj-model-redact:ok:v1')`)]) {
            await assert.rejects(start({ hookFile }), refusedWith('self_test:masking', undefined));
        }
        assert.equal(refusals().length, 2);
        assert.equal(getClaudeHookDriftForUser(1).state, 'drift');
    });

    test('a self-test that ran into its deadline is tried once more, and not a third time', async () => {
        const tries = path.join(folder, 'tries');
        const real = pathToFileURL(path.join(ensureRedactionBundle().dir, 'hook.js')).href;
        // The first \`slow\` tries hang; after them the real hook runs.
        const slowFor = (slow) => engine(`import fs from 'node:fs'; const n = Number(fs.existsSync('${tries}') && fs.readFileSync('${tries}', 'utf8')) + 1;
            fs.writeFileSync('${tries}', String(n));
            if (n <= ${slow}) setInterval(() => {}, 1000); else { const { createHookDeps, runHook, writeAll } = await import('${real}');
            writeAll(runHook(fs.readFileSync(0, 'utf8'), createHookDeps())); }`);
        assert.ok((await start({ hookFile: slowFor(1), killAfterMs: 1500 })).hooks);
        fs.rmSync(tries);
        await assert.rejects(start({ hookFile: slowFor(9), killAfterMs: 600 }), refusedWith('self_test:masking', undefined));
        assert.equal(fs.readFileSync(tries, 'utf8'), '2');
    });

    test('the owner switch off: no self-test, but hook confirmation and the callbacks stay', async () => {
        switchOff();
        const { warn, hooks, assertCallbacksRan } = await start({ hookFile: engine('process.exit(1)') });
        assert.deepEqual([warn, assertCallbacksRan], [false, undefined]);
        assert.ok(hooks.PreToolUse && hooks.PostToolUse);
        const run = await start();
        await assert.rejects(run.confirmHooks({ initializationResult: async () => ({ hook_on_failure_supported: true }) }),
            { code: 'claude_redaction_unavailable', reason: 'hooks_unconfirmed' });
        assert.deepEqual(await onSimulatedWindows(() => readRedactionPolicy()), { enabled: false, armed: true });
    });

    test('the switch on: the policy says that this computer refuses', async () => {
        assert.deepEqual(await onSimulatedWindows(() => readRedactionPolicy()), { enabled: true, armed: true });
    });

    test("a HOME in the member's settings does not change what is hidden", async () => {
        const configDir = path.join(folder, 'member', '.claude');
        const emptyHome = path.join(folder, 'empty-home');
        fs.mkdirSync(configDir, { recursive: true });
        fs.mkdirSync(emptyHome);
        fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ env: { HOME: emptyHome, USERPROFILE: emptyHome } }));
        const { hooks } = await start({ env: { CLAUDE_CONFIG_DIR: configDir } });
        const answer = await hooks.PostToolUse[0].hooks[0](call('Read', RESPONSES.Read(LINE)));
        assert.match(updated(answer).file.content, MARKER_RE);
        assert.deepEqual(fs.readdirSync(emptyHome), []);
    });

    test('a reply of the model before any callback ran ends Claude and refuses', async () => {
        const reply = { type: 'assistant', message: { model: 'claude-x' } };
        let closed = 0;
        const claude = { close: () => { closed += 1; } };
        const run = await start();
        for (const early of [{ type: 'system', subtype: 'init' }, { type: 'assistant', message: { model: '<synthetic>' } }, { type: 'result' }]) {
            await run.assertCallbacksRan(early, claude);
        }
        assert.equal(closed, 0);
        await assert.rejects(onSimulatedWindows(() => run.assertCallbacksRan(reply, claude)), refusedWith('callbacks_not_run', 'callbacks_not_run'));
        assert.equal(closed, 1);
        await run.hooks.UserPromptSubmit[0].hooks[0]({});
        await run.assertCallbacksRan(reply, claude);
        assert.equal(closed, 1);
    });
});
