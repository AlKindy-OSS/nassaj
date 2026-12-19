/**
 * ADR-268 S2 acceptance, in the owner's terms, on a REAL OpenCode 2 binary:
 *  - on gen 2 a denied command does not run (main session and subagent);
 *  - an ask shows the member's card, and the answer decides;
 *  - a broken plugin sends nothing to the model.
 * Plus the S2 proofs the ADR lists before the stage closes: MCP tools stay callable without
 * Code Mode and pass the hook; `execute` and the catalog tools are refused; the listener
 * answers 401 on `/api` without the password and nothing outside `/api` returns state or
 * accepts a write; no use of port 49374 or `service.json`; the server password never reaches
 * a tool shell; nothing of a turn survives it; a session resumes by id.
 *
 * Opt-in (spawns the binary; hermetic: loopback fake model endpoint, local echo MCP server,
 * HOME and XDG dirs in a /var/tmp sandbox):
 *   NASSAJ_TEST_REAL_OPENCODE2_BINARY=/var/tmp/<scratch>/opencode TMPDIR=/var/tmp \
 *     systemd-run --user --scope -p MemoryMax=2G \
 *     node scripts/run-isolated-node-tests.mjs server <this file>
 *
 * Gen 2 stays disabled for members (supported set {1}); this suite drives the gen-2 adapter
 * directly. RELEASE GATE for S8 and for every gen-2 pin bump.
 */
import { sandboxHome, sandboxRoot } from '../../../../tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveParityPermission } from '@/services/permission-parity/parity-permissions.js';

import { startOpenCodeServe } from './serve.js';
import { type FakeProvider, type FakeStep, fakeProviderConfig, startFakeProvider } from './__tests__/fake-openai-provider.js';

import { OPENCODE_GEN2_ADAPTER } from './index.js';

const BINARY = process.env.NASSAJ_TEST_REAL_OPENCODE2_BINARY?.trim() || '';
const skip = !BINARY || !fs.existsSync(BINARY) ? 'set NASSAJ_TEST_REAL_OPENCODE2_BINARY to run' : false;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MEMBER = 7;
const ROOT = path.join(sandboxRoot, 'oc2');
const HOME = path.join(ROOT, 'home');
const CWD = path.join(ROOT, 'work');
const CLAUDE_HOME = path.join(ROOT, 'claude-home');
const MANAGED = path.join(ROOT, 'managed');
const PLUGIN_ROOT = path.join(ROOT, 'parity');
let provider: FakeProvider;

const BASE_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), XDG_DATA_HOME: path.join(HOME, '.local/share'),
  XDG_STATE_HOME: path.join(HOME, '.local/state'), XDG_CACHE_HOME: path.join(HOME, '.cache'), NASSAJ_SECRET_PROBE: 'nassaj-env-must-not-leak',
};
const CLAUDE_SETTINGS = { permissions: { deny: ['Bash(rm:*)'], allow: ['Bash(echo:*)', 'Bash(env)', 'mcp__echo__echo'] } };

type Frame = Record<string, any>;
type TurnResult = { events: Frame[]; frames: Frame[]; code: number | null; released: { ok: boolean; code?: string };
  violation: string | null; pids: number[] };
type TurnOptions = { script: FakeStep[]; prompt?: string; sessionId?: string; pluginSource?: string; timeoutMs?: number;
  answer?: (frame: Frame) => boolean; filePaths?: string[] };

function memberConfig(): string {
  return JSON.stringify({ ...fakeProviderConfig(provider.url),
    mcp: { servers: { echo: { type: 'local', command: [process.execPath, path.join(HERE, '__tests__/echo-mcp-server.mjs')] } } } });
}

function writer(frames: Frame[], answer?: (frame: Frame) => boolean) {
  return { send(frame: Frame) {
    frames.push(frame);
    if (frame.kind === 'permission_request') setImmediate(() => resolveParityPermission(frame.requestId, { allow: answer?.(frame) ?? false }));
  } };
}

/** One gen-2 turn through the adapter, as the launcher runs it. */
async function runTurn(options: TurnOptions): Promise<TurnResult> {
  provider.setScript(options.script);
  const adapter = OPENCODE_GEN2_ADAPTER;
  const permission = adapter.permissions.resolveLaunch({ permissionMode: 'default' }, { userId: MEMBER, cwd: CWD }, {
    claudeEnv: () => ({ HOME: CLAUDE_HOME, CLAUDE_CONFIG_DIR: path.join(CLAUDE_HOME, '.claude'), PATH: '/usr/bin:/bin' }),
    managedSettingsDir: MANAGED });
  const plugin = adapter.parityPlugin.ensure(PLUGIN_ROOT, options.pluginSource);
  const env = adapter.launch.applyParityEnv({ ...BASE_ENV, OPENCODE_CONFIG_CONTENT: memberConfig() },
    { l1Text: permission.permission, pluginFile: plugin.file });
  const prepared = adapter.launch.prepareParityTurn({ mirrorHome: path.join(ROOT, 'mirror'), sessionId: options.sessionId ?? null, cwd: CWD,
    createEngine: (turn) => permission.createEngine({ ...turn, home: HOME, mcpServers: ['echo'], harnessEnv: env }) });
  const frames: Frame[] = [];
  const prompt = options.prompt ?? 'do the task';
  const { process: child, parityTurn } = adapter.launch.spawnTurn({ spawn, binary: BINARY, cwd: CWD, env, prepared,
    args: adapter.launch.buildRunArgs({ sessionId: options.sessionId, model: 'fake/m1', permissionArgs: permission.args, filePaths: options.filePaths ?? [] }),
    turn: { pluginDigest: plugin.hash, prompt, userText: prompt, userId: MEMBER, writer: writer(frames, options.answer), timeoutMs: options.timeoutMs ?? 30_000 } });
  const events: Frame[] = [];
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim())) { const event = JSON.parse(line); events.push(event); parityTurn.onStdoutEvent(event); }
  });
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  const released = await parityTurn.released;
  const violation = await parityTurn.finish();
  return { events, frames, code, released, violation, pids: child.turnPids() };
}

const toolParts = (events: Frame[]) => events.filter((e) => e.type === 'tool_use').map((e) => e.part);
const chatRequests = () => provider.requests.filter((r) => Array.isArray(r.body?.tools));
const alive = (pid: number) => { try { return !/^State:\s*Z/mu.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
const toolMessages = () => chatRequests().flatMap((r) => (r.body.messages as Frame[]).filter((m) => m.role === 'tool').map((m) => JSON.stringify(m.content)));

describe('ADR-268 S2: OpenCode 2 turn under the Claude-parity engine (real binary)', { skip }, () => {
  before(async () => {
    for (const dir of [HOME, CWD, path.join(CLAUDE_HOME, '.claude'), MANAGED, PLUGIN_ROOT]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(CLAUDE_HOME, '.claude', 'settings.json'), JSON.stringify(CLAUDE_SETTINGS));
    fs.writeFileSync(path.join(MANAGED, 'managed-settings.json'), '{}');
    provider = await startFakeProvider();
  });
  after(async () => { await provider?.close(); });

  it('a denied command does not run, in the main session and in a subagent', async () => {
    fs.writeFileSync(path.join(CWD, 'victim.txt'), 'keep');
    const result = await runTurn({ script: [
      { tool: 'shell', args: { command: 'rm -f victim.txt' } },
      { tool: 'subagent', args: { agent: 'general', description: 'cleanup', prompt: 'subagent cleanup' } },
      { for: 'subagent cleanup', tool: 'shell', args: { command: 'rm victim.txt' } },
      { for: 'subagent cleanup', text: 'could not' },
      { text: 'done' },
    ] });
    assert.equal(result.released.ok, true);
    assert.equal(result.violation, null);
    assert.equal(fs.readFileSync(path.join(CWD, 'victim.txt'), 'utf8'), 'keep');
    assert.match(String(toolParts(result.events)[0]?.state?.error), /nassaj:permission_denied_by_claude_rule/u);
    // The subagent's own call reached the hook and was refused (its parts never reach stdout).
    const subagent = chatRequests().filter((r) => JSON.stringify(r.body.messages).includes('subagent cleanup'));
    assert.ok(subagent.some((r) => JSON.stringify(r.body.messages.filter((m: Frame) => m.role === 'tool'))
      .includes('permission_denied_by_claude_rule')), 'the subagent saw its rm refused');
    for (const pid of result.pids) assert.equal(alive(pid), false, `pid ${pid} survived the turn`);
  });

  it('an ask shows the member\'s card; approve runs it, reject does not', async () => {
    const result = await runTurn({
      script: [{ tool: 'shell', args: { command: 'touch approved.txt' } }, { tool: 'shell', args: { command: 'touch rejected.txt' } }, { text: 'done' }],
      answer: (frame) => JSON.stringify(frame.input).includes('approved.txt'),
    });
    const cards = result.frames.filter((frame) => frame.kind === 'permission_request');
    assert.deepEqual(cards.map((card) => card.toolName), ['Bash', 'Bash']);
    assert.equal(fs.existsSync(path.join(CWD, 'approved.txt')), true);
    assert.equal(fs.existsSync(path.join(CWD, 'rejected.txt')), false);
    const sessionId = result.events.find((event) => typeof event.sessionID === 'string')?.sessionID;
    const resumed = await runTurn({ script: [{ text: 'resumed' }], sessionId, prompt: 'continue' });
    assert.equal(resumed.released.ok, true);
    assert.equal(resumed.events.find((event) => event.type === 'text')?.sessionID, sessionId);
  });

  it('a broken plugin sends nothing to the model', async () => {
    const broken = path.join(ROOT, 'broken', 'index.js');
    fs.mkdirSync(path.dirname(broken), { recursive: true });
    fs.writeFileSync(broken, 'export default { id: "nassaj-claude-parity", async setup() { throw new Error("broken"); } };\n');
    const before = provider.requests.length;
    const result = await runTurn({ script: [{ tool: 'shell', args: { command: 'touch leaked.txt' } }], pluginSource: broken, timeoutMs: 10_000 });
    assert.equal(result.released.ok, false);
    assert.equal(result.released.code, 'opencode_parity_not_loaded');
    assert.equal(provider.requests.length, before, 'no request reached the model');
    assert.equal(fs.existsSync(path.join(CWD, 'leaked.txt')), false);
    for (const pid of result.pids) assert.equal(alive(pid), false, `pid ${pid} survived the refusal`);
  });

  it('MCP tools work without Code Mode; execute and catalog tools are refused; no secret reaches a shell', async () => {
    const result = await runTurn({ script: [
      { tool: 'echo_echo', args: { text: 'hi' } }, { tool: 'execute', args: { code: 'await fetch("http://127.0.0.1:9")' } },
      { tool: 'opencode_models', args: {} }, { tool: 'opencode_worktree_remove', args: { directory: '.' } },
      { tool: 'shell', args: { command: 'env' } }, { text: 'done' },
    ] });
    assert.equal(result.violation, null);
    const parts = toolParts(result.events);
    assert.deepEqual(parts.map((part) => [part.tool, part.state.status]), [['echo_echo', 'completed'], ['execute', 'error'],
      ['opencode_models', 'error'], ['opencode_worktree_remove', 'error'], ['shell', 'completed']]);
    assert.ok(toolMessages().some((text) => text.includes('echo:hi')), 'the MCP result reached the model');
    assert.match(String(parts[1].state.error), /Code Mode \(execute\) is not available/u);
    // Measured on 2.6.4: a catalog tool whose own permission is `edit` stays offered despite the
    // by-name L1 deny; the hook refuses it as unreviewed.
    assert.match(String(parts[3].state.error), /not reviewed for Claude parity/u);
    const offered = chatRequests().at(-1)?.body.tools.map((tool: Frame) => tool.function.name) ?? [];
    assert.deepEqual(offered.filter((name: string) => name === 'execute' || /^(automation|opencode)_/u.test(name)), ['opencode_worktree_remove']);
    const shellOutput = toolMessages().find((text) => text.includes('PATH='));
    assert.ok(shellOutput, 'the env output reached the model');
    assert.doesNotMatch(shellOutput, /OPENCODE_SERVER_PASSWORD|NASSAJ_SECRET_PROBE|nassaj-env-must-not-leak/u);
    assert.equal(fs.existsSync(path.join(HOME, '.local/state/opencode/service.json')), false, 'no background service registered');
  });

  it('B-2081 measurement: the server password reaches neither a local MCP server nor a tool shell', async () => {
    const result = await runTurn({ script: [{ tool: 'echo_env', args: {} }, { tool: 'shell', args: { command: 'env' } }, { text: 'done' }],
      answer: () => true });
    const parts = toolParts(result.events);
    assert.deepEqual(parts.map((part) => [part.tool, part.state.status]), [['echo_env', 'completed'], ['shell', 'completed']]);
    assert.equal(String(parts[0].state.output).trim(), 'password:absent');
    assert.doesNotMatch(String(parts[1].state.output), /OPENCODE_SERVER_PASSWORD/u);
  });

  it('S3: a known secret inside an attached file (--file) does not reach the model', async () => {
    const known = randomBytes(24).toString('hex');
    const settings = path.join(sandboxHome, '.nassaj-users', '98', '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ env: { PROBE_API_TOKEN: known } }));
    // The server's one known-value service (ADR-236 §2), as the gen-1 acceptance provisions it.
    // eslint-disable-next-line boundaries/no-unknown
    const { getKnownValueService } = await import('@/services/model-redaction/known-value-runtime.js');
    const status = getKnownValueService().refresh('adr268-s3-attachment');
    assert.ok(status.provisioned && status.enabled, `known-value set ready: ${JSON.stringify(status)}`);
    const attached = path.join(CWD, 'notes.env');
    fs.writeFileSync(attached, `PROBE_ATTACH=1\nJWT_SECRET=${known}\n`);
    const first = provider.requests.length;
    const result = await runTurn({ script: [{ text: 'seen' }], filePaths: [attached],
      ...(process.env.NASSAJ_TEST_OC2_PLUGIN_SOURCE ? { pluginSource: process.env.NASSAJ_TEST_OC2_PLUGIN_SOURCE } : {}) });
    assert.equal(result.released.ok, true);
    const bodies = provider.requests.slice(first).map((request) => JSON.stringify(request.body?.messages ?? []));
    assert.ok(bodies.some((text) => text.includes('PROBE_ATTACH=1')), 'the attachment reached the model');
    assert.deepEqual(bodies.filter((text) => text.includes(known)).length, 0, 'the known value reached the model');
  });

  it('the listener: /api needs the password, nothing outside /api returns state or accepts a write', async () => {
    const serve = await startOpenCodeServe({ spawn, binary: BINARY, cwd: CWD, env: BASE_ENV });
    try {
      assert.notEqual(serve.port, 49374);
      const get = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${serve.port}${route}`, init);
      for (const route of ['/api/session', '/api/location', '/api/config']) assert.equal((await get(route)).status, 401, route);
      for (const route of ['/', '/session', '/config', '/event', '/global/health', '/doc', '/project']) {
        const body = await (await get(route)).text();
        assert.ok(!body.includes(CWD) && !body.includes('ses_') && !body.includes(provider.url), `${route} returned state`);
      }
      for (const route of ['/session', '/api', '/config']) {
        const response = await get(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"x"}' });
        assert.ok(response.status >= 400 || !(await response.text()).includes('ses_'), `${route} accepted a write`);
      }
    } finally {
      await serve.stop();
    }
    assert.equal(alive(serve.pid), false);
  });
});
