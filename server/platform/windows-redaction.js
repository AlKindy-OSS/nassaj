/**
 * Secret redaction for Claude on Windows (T-2255, ADR-276). Elsewhere Claude runs the redaction hook as a
 * `sh` command from its settings. Windows has no `sh`, so the server gives the SDK a callback that runs the
 * same unchanged hook.js. A result that could not be checked is withheld: Claude drops a replacement of the
 * wrong shape without a word and sends the raw text, so every path here ends in a shape the tool knows.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { adapterFor, SHAPE } from '../assets/claude-hooks/model-secret-redact/claude-shapes.js';
import { defaultRedactionDir } from '../services/model-redaction/host-fingerprint-set.js';
import { judgeModelWrite, MARKER_RE, writeGuardMessage } from '../services/model-redaction/model-write-guard.js';
import { ensureRedactionBundle } from '../services/model-redaction/redaction-bundle-deploy.js';
import { withheldText } from '../services/permission-parity/tool-output-redaction.js';
import { resolveHarnessBinary } from '../shared/harness-binaries.js';

import { judgeWindowsWrite } from './windows-write-check.js';

const ALLOW_TOKEN = 'nassaj-model-redact:ok:v1';
const KILL_AFTER_MS = 4_000;
/** Largest hook answer: its 4 MiB of text, escaped. */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
/** Seconds. Claude sends the raw output when a callback is late, so this is far beyond any deadline here. */
const CALLBACK_TIMEOUT_S = 600;
/** The first Claude Code that blocks the tool when a callback with `onFailure: 'block'` fails. */
export const MIN_WINDOWS_CLAUDE = '2.1.295';
const READ_TOOLS = 'Bash|PowerShell|Read|WebFetch|Agent|Task|Grep|Glob|mcp__.*|ReadMcpResourceTool';
const WRITE_TOOLS = 'Edit|Write|MultiEdit|NotebookEdit|Monitor';

const withheldShell = (text) => ({ stdout: text, stderr: '', interrupted: false, isImage: false, noOutputExpected: false });

/** The complete result each tool may return, holding only `text`. */
const WITHHELD_SHAPES = {
    Bash: withheldShell,
    PowerShell: withheldShell,
    Read: (text, input) => ({ type: 'text',
        file: { filePath: String(input?.file_path ?? ''), content: text, numLines: 1, startLine: 1, totalLines: 1 } }),
    WebFetch: (text, input) => ({ bytes: 0, code: 200, codeText: '', result: text, durationMs: 0, url: String(input?.url ?? '') }),
    Grep: (text) => ({ mode: 'content', numFiles: 0, filenames: [], content: text, numLines: 1 }),
    Glob: (text) => ({ filenames: [text], durationMs: 0, numFiles: 1, truncated: false }),
    ReadMcpResourceTool: (text, input) => ({ contents: [{ uri: String(input?.uri ?? ''), mimeType: 'text/plain', text }] }),
    Agent: withheldAgent,
    Task: withheldAgent,
};

/** A finished sub-agent's result, or for one started in the background only what Claude needs to follow it. */
function withheldAgent(text, input, response) {
    const field = (name) => String(response?.[name] ?? input?.[name] ?? '');
    if (response?.status === 'async_launched') {
        return { isAsync: true, status: 'async_launched', agentId: field('agentId'), description: field('description'),
            prompt: field('prompt'), outputFile: field('outputFile') };
    }
    return {
        status: 'completed', agentId: field('agentId'), prompt: field('prompt'), content: [{ type: 'text', text }],
        totalToolUseCount: 0, totalDurationMs: 0, totalTokens: 0,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
            server_tool_use: null, service_tier: null, cache_creation: null },
    };
}

const replacement = (updatedToolOutput) => ({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput } });

function withhold({ tool_name: tool, tool_input: input, tool_response: response }, code) {
    const shape = WITHHELD_SHAPES[tool] ?? ((text) => [{ type: 'text', text }]);
    return replacement(shape(withheldText(code), input, response));
}

/** The bundle knows Bash, and paths with `/`. The input only tells its rules what kind of text this is. */
function asBundleCall(input) {
    const withSlashes = Object.fromEntries(Object.entries(input.tool_input ?? {})
        .map(([key, value]) => [key, typeof value === 'string' ? value.replaceAll('\\', '/') : value]));
    return { ...input, tool_name: input.tool_name === 'PowerShell' ? 'Bash' : input.tool_name, tool_input: withSlashes };
}

/** What `hookFile` prints for `payload`. Rejects with the code of the reason; the process never outlives this. */
function runEngine(hookFile, payload, killAfterMs) {
    return new Promise((resolve, reject) => {
        const home = os.homedir();
        const env = { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot ?? '' };
        const child = spawn(process.execPath, [hookFile], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        const chunks = [];
        let bytes = 0;
        const fail = (code) => {
            child.kill('SIGKILL');
            reject(new Error(code));
        };
        const timer = setTimeout(fail, killAfterMs, 'deadline');
        child.stdout.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > MAX_ANSWER_BYTES) fail('oversize');
            else chunks.push(chunk);
        });
        child.on('error', () => fail('engine_failed'));
        child.on('close', (status) => {
            clearTimeout(timer);
            if (status === 0) resolve(Buffer.concat(chunks).toString('utf8'));
            else reject(new Error('engine_failed'));
        });
        child.stdin.on('error', () => {}); // An engine that ends early is judged by its exit and its answer.
        child.stdin.end(JSON.stringify(payload));
    });
}

/** The replacement the engine printed, or null when the output may pass as it is. */
function parseAnswer(answer, adapter) {
    if (!answer.startsWith(ALLOW_TOKEN)) throw new Error('engine_failed');
    if (answer === ALLOW_TOKEN) return null;
    const updated = JSON.parse(answer.slice(ALLOW_TOKEN.length)).hookSpecificOutput.updatedToolOutput;
    if (adapter.check(updated) !== SHAPE.OK) throw new Error('engine_failed');
    return updated;
}

/**
 * The PostToolUse answer for one finished tool call: nothing when it is clean, its masked form, or a
 * withheld one. Never rejects.
 * @param {object} input Claude's PostToolUse input
 * @param {{hookFile?: string, killAfterMs?: number}} [options] tests only
 */
export async function redactToolResult(input, { hookFile, killAfterMs = KILL_AFTER_MS } = {}) {
    try {
        const bundle = ensureRedactionBundle();
        if (!bundle.verified) return withhold(input, 'bundle_unverified');
        // Use the adapter sealed in the startup manifest. The engine still requires a verified deployment.
        const payload = asBundleCall(input);
        const adapter = adapterFor(payload.tool_name);
        const shape = adapter?.check(payload.tool_response);
        // Images and PDFs, as on every platform.
        if (!adapter || shape === SHAPE.UNHANDLED) return {};
        if (shape !== SHAPE.OK) return withhold(input, 'unknown_shape');
        const updated = parseAnswer(await runEngine(hookFile ?? path.join(bundle.dir, 'hook.js'), payload, killAfterMs), adapter);
        return updated ? replacement(updated) : {};
    } catch (error) {
        return withhold(input, /^[a-z_]+$/.test(error?.message) ? error.message : 'engine_failed');
    }
}

/** The PreToolUse answer: a denial when the write guard or its Windows half objects, else no opinion. */
export async function guardToolCall(input) {
    const asBash = input.tool_name === 'PowerShell' ? { ...input, tool_name: 'Bash' } : input;
    const verdict = judgeModelWrite(asBash) ?? judgeWindowsWrite(input);
    if (!verdict) return {};
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: writeGuardMessage(verdict) } };
}

/**
 * The SDK hooks of one run, which stand in for the settings entries of the other platforms. The check before
 * a tool also covers the tools that only read: when Claude cannot reach this server, it blocks the tool, so
 * no output exists that the check after it would have had to look at.
 * `hasRun` is true once Claude called one of them; it does so for the prompt, before the model is asked.
 */
export function windowsRedactionCallbacks() {
    let ran = false;
    const noteRun = async () => {
        ran = true;
        return {};
    };
    return {
        hasRun: () => ran,
        hooks: {
            UserPromptSubmit: [{ hooks: [noteRun] }],
            PreToolUse: [{ matcher: `${READ_TOOLS}|${WRITE_TOOLS}`, timeout: CALLBACK_TIMEOUT_S, onFailure: 'block', hooks: [guardToolCall] }],
            PostToolUse: [{ matcher: READ_TOOLS, timeout: CALLBACK_TIMEOUT_S, hooks: [(input) => redactToolResult(input)] }],
        },
    };
}

/** What a fresh made-up token comes back as: 'masked', 'deadline', or 'failed' for raw and any other end. */
async function selfTest(options) {
    const token = `ghp_${crypto.randomBytes(18).toString('hex')}`;
    const output = await redactToolResult({ hook_event_name: 'PostToolUse', tool_name: 'PowerShell', tool_input: { command: 'self-test' },
        tool_response: withheldShell(token) }, options);
    const text = output.hookSpecificOutput?.updatedToolOutput?.stdout ?? '';
    if (text === withheldText('deadline')) return 'deadline';
    return MARKER_RE.test(text) && !text.includes(token) ? 'masked' : 'failed';
}

/** A busy computer can miss the deadline once, so that is tried once more. */
async function masksToken(options) {
    const outcome = await selfTest(options);
    return (outcome === 'deadline' ? await selfTest(options) : outcome) === 'masked';
}

/** True when a backslash write to the redaction folder is denied. */
async function guardsItsFolder() {
    const output = await guardToolCall({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: os.homedir(),
        tool_input: { file_path: `${defaultRedactionDir()}\\self-test`, content: '' } });
    return output.hookSpecificOutput?.permissionDecision === 'deny';
}

/** The version the installed Claude reports, null when it reports none, or undefined when there is no Claude. */
async function installedClaudeVersion() {
    const program = resolveHarnessBinary('claude');
    if (!path.isAbsolute(program) || !fs.existsSync(program)) return undefined;
    return new Promise((resolve) => {
        execFile(program, ['--version'], { timeout: 10_000, windowsHide: true },
            (error, stdout) => resolve(error ? null : /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? null));
    });
}

function isSupportedClaude(version) {
    const parts = String(version ?? '').split('.').map(Number);
    const wanted = MIN_WINDOWS_CLAUDE.split('.').map(Number);
    if (parts.length !== wanted.length) return false;
    const at = wanted.findIndex((number, index) => parts[index] !== number);
    return at === -1 || parts[at] > wanted[at];
}

/**
 * Why Claude may not start on Windows; empty when it may. The gate (claude-redaction-gate.js) refuses with it.
 * With the owner's switch off only the version counts: the callbacks need it.
 * @param {{redactionOn: boolean, hookFile?: string, killAfterMs?: number, claudeVersion?: Function}} options
 *   everything but `redactionOn` is for tests
 * @returns {Promise<string[]>} problem codes
 */
export async function windowsRedactionProblems({ redactionOn, claudeVersion = installedClaudeVersion, ...engine }) {
    const version = await claudeVersion();
    if (version === undefined) return ['claude_not_found'];
    if (!isSupportedClaude(version)) return ['claude_outdated'];
    if (!redactionOn) return [];
    const problems = [];
    if (!await guardsItsFolder()) problems.push('self_test:write_check');
    if (!await masksToken(engine)) problems.push('self_test:masking');
    return problems;
}
