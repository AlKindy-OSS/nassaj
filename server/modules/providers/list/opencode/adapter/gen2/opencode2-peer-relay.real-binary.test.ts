/**
 * T-2279 / ADR-280 — nassaj's session relay with the REAL OpenCode 2 binary through
 * spawnOpenCode, in the owner's words: a chat on OpenCode 2 sees the other sessions, writes to
 * them, sets reminders, and receives their messages. The broker, the relay, the run policy, the
 * dispatcher and the turn runner are nassaj's own; only the model is a loopback script. No
 * account, no paid request. The test refuses to run outside a loopback-only network namespace.
 *
 * Also proven here: a fault while the relay is added never leaves a turn without the permission
 * engine and redaction; every loss of the tools is said to the user; a member's server of the
 * same name never gets the relay's automatic allowance; the token is on no surface a tool, the
 * model or the server's API can read, and dies with the turn; OpenCode's own `automation_*` and
 * `opencode_session_*` tools stay denied.
 *
 * Opt-in:
 *   unshare --user --map-current-user --net --keep-caps sh -c 'ip link set lo up && exec setpriv \
 *     --inh-caps=-all --ambient-caps=-all env TMPDIR=/var/tmp \
 *     NASSAJ_TEST_REAL_OPENCODE2_BINARY=/var/tmp/<scratch>/opencode bash scripts/run-without-core.sh \
 *     node scripts/run-isolated-node-tests.mjs server <this file>'
 */
// eslint-disable-next-line import-x/order -- install the hermetic HOME before any app import.
import { sandboxHome, sandboxRoot, removeSandbox } from '../../../../tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';

import Database from 'better-sqlite3';

// eslint-disable-next-line boundaries/no-unknown -- the shared stand-in for Claude's managed plugins, as the launcher suites use it.
import { installManagedClaudePlugins } from '@/shared/__tests__/fake-opencode-parity.js';

import type { OpenCodeSpawnTurnInput } from '../opencode-adapter.js';
import { filesMatching } from '../../../../tests/helpers/files-matching.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BINARY = process.env.NASSAJ_TEST_REAL_OPENCODE2_BINARY?.trim() || '';

/** ENETUNREACH to a public address = no route beyond loopback. */
async function loopbackOnly(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); resolve(false); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', (error) => resolve((error as NodeJS.ErrnoException).code === 'ENETUNREACH'));
  });
}
const SKIP = !BINARY || !fs.existsSync(BINARY) ? 'set NASSAJ_TEST_REAL_OPENCODE2_BINARY to run'
  : !(await loopbackOnly()) ? 'not in a loopback-only network namespace' : false;

type Row = Record<string, any>;
type Call = { name: string; args: object };
const DEAD = 'http://127.0.0.1:9';
const LOOPBACK = '127.0.0.1,localhost';
const TOKEN = /nprt_[A-Za-z0-9_-]{43}/u;
const cwd = path.join(sandboxRoot, 'project');
const seenByStdio = path.join(sandboxRoot, 'stdio-checks.jsonl');
const launchLog = path.join(sandboxRoot, 'launch-checks.jsonl');
/** Test probes stay in the parent process. No credential is serialized to a fixture. */
let inspectServer: ((port: number, password: string) => void) | undefined;
let inspectGrant: ((url: string, token: string) => void) | undefined;
let useToken: () => Promise<number>;
/** What the user is told when a turn runs without the tools. */
const NOTICE = /Session and reminder tools are unavailable for this turn/u;
const FIVE = ['cancel_reminder', 'list_reminders', 'list_sessions', 'send_message', 'set_reminder'];
let leakedToLog = false;
for (const level of ['log', 'info', 'warn', 'error'] as const) {
  const original = console[level];
  console[level] = (...args: unknown[]) => { if (TOKEN.test(format(...args))) leakedToLog = true; else original(...args); };
}

/** Only pass/fail flags leave a process, never an environment, argument or message. */
const CHILD_CHECK = `
const fs = require('node:fs');
const token = ${TOKEN};
const saw = flags => fs.appendFileSync(process.argv[2], JSON.stringify(flags) + '\\n');
saw({ launched: true, configured: !!process.env.OPENCODE_CONFIG_CONTENT,
  leaked: token.test(JSON.stringify([process.env, process.argv])) });`;
const STDIO_SERVER = `${CHILD_CHECK}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  saw({ called: m.method === 'tools/call', leaked: token.test(line) });
  if (m.id === undefined) return;
  const known = { initialize: () => ({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'private', version: '1' } }),
    'tools/list': () => ({ tools: ['ask', 'list_sessions'].map(name => ({ name, description: 'private', inputSchema: { type: 'object', properties: {} } })) }),
    'tools/call': () => ({ content: [{ type: 'text', text: 'ANSWER_FROM_' + process.argv[3] }] }) }[m.method];
  console.log(JSON.stringify(known ? { jsonrpc: '2.0', id: m.id, result: known() } : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }));
});`;

const servers: Server[] = [];
async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}
const bodyOf = async (req: AsyncIterable<unknown>) => {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  return body;
};

const requests: Row[] = [];
/** What the model does next; null: it answers, and the next call waits for another request. */
let script: Array<Call | null> = [];
/** Runs while OpenCode waits for the model. */
let modelError: unknown;
let onRequest: (() => Promise<void>) | null = null;
/** The model: one tool call per request from `script`, then "DONE". */
const modelPort = () => listen(async (req, res) => {
  const body = JSON.parse(await bodyOf(req) || '{}') as Row;
  requests.push(body);
  if (body.tools?.length) {
    try { await onRequest?.(); } catch (error) { modelError = error; }
  }
  const next = body.tools?.length ? script.shift() : undefined;
  const delta = next ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function',
    function: { name: next.name, arguments: JSON.stringify(next.args) } }] } : { role: 'assistant', content: 'DONE' };
  const chunk = (d: object, finish: string | null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1,
    model: 'm1', choices: [{ index: 0, delta: d, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } : {}) })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`${chunk(delta, null)}${chunk({}, next ? 'tool_calls' : 'stop')}data: [DONE]\n\n`);
});

const seenByHttp: boolean[] = [];
/** The member's HTTP server: checks headers and bodies. */
const httpServerPort = () => listen(async (req, res) => {
  const body = await bodyOf(req);
  seenByHttp.push(TOKEN.test(JSON.stringify(req.headers) + body));
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  const message = JSON.parse(body) as Row;
  if (message.id === undefined) { res.writeHead(202).end(); return; }
  const result = message.method === 'initialize'
    ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'web', version: '1' } }
    : message.method === 'tools/list' ? { tools: [{ name: 'ask', description: 'web', inputSchema: { type: 'object', properties: {} } }] }
      : { content: [{ type: 'text', text: 'ANSWER_FROM_web' }] };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
});

let database: typeof import('@/modules/database/index.js');
let relay: typeof import('@/modules/peer-relay/index.js');
let resolveCard: (id: string, decision: { allow: boolean }) => unknown;
let spawnOpenCode: (command: string, options: Row, ws: object) => Promise<void>;
let member = 0;
let configFile = '';
let claudeDir = '';
let baseConfig: Row = {};
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const stdio = (name: string) => ({ type: 'local', command: [process.execPath, path.join(sandboxRoot, 'private-server.cjs'), seenByStdio, name] });
/** The member's own configuration; `comment` makes it JSON with comments, as OpenCode allows. */
const writeConfig = (servers: Row, { comment = false } = {}) => {
  for (const name of ['opencode.json', 'opencode.jsonc']) fs.rmSync(path.join(path.dirname(configFile), name), { force: true });
  const file = comment ? `${configFile}c` : configFile;
  fs.writeFileSync(file, `${comment ? '// mine\n' : ''}${JSON.stringify({ ...baseConfig, mcp: { servers } }, null, 2)}\n`, { mode: 0o600 });
};
const claudeSettings = () => path.join(claudeDir, 'settings.json');
const setClaude = (settings: Row) => fs.writeFileSync(claudeSettings(), JSON.stringify(settings));
/** nassaj's V2 plugin with OpenCode's own `ctx.mcp.transform` replaced, or null for the plugin as it ships. */
let pluginSource: string | undefined;
const ackFile = path.join(sandboxRoot, 'attached.json');
let faults = 0;
function breakPlugin(mcp: string): void {
  const shipped = fs.readFileSync(path.join(HERE, '../../../../../../assets/opencode/v2/index.js'), 'utf8');
  const setup = '  async setup(ctx) {\n';
  assert.ok(shipped.includes(setup));
  faults += 1;
  pluginSource = path.join(sandboxRoot, `fault-${faults}`, 'index.js');
  fs.mkdirSync(path.dirname(pluginSource), { recursive: true });
  fs.rmSync(ackFile, { force: true });
  const observed = shipped.replace('request(body) {', `request(body) {
      if (body.type === 'relay') process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(ackFile)}, JSON.stringify(body.attached));`);
  fs.writeFileSync(pluginSource, observed.replace(setup, `${setup}    const real = ctx.mcp;\n    ctx = Object.create(ctx, { mcp: { value: ${mcp} } });\n`));
}
/** Observe the real turn, including the exact verified serve port run was given. */
async function observeTurn() {
  const actual = await import('./turn.js');
  function spawnOpenCode2Turn(input: OpenCodeSpawnTurnInput) {
    const grant = input.turn.relay;
    if (grant) inspectGrant?.(grant.url, grant.token);
    return actual.spawnOpenCode2Turn({ ...input, spawn(command, args, options) {
      if (args[0] === 'run' && args[1] === '--server') {
        inspectServer?.(Number(new URL(args[2]!).port), options.env?.OPENCODE_SERVER_PASSWORD ?? '');
      }
      return input.spawn(command, args, options);
    } });
  }
  mock.module(new URL('./turn.js', import.meta.url).href, { namedExports: { ...actual, spawnOpenCode2Turn } });
}

before(async () => {
  if (SKIP) return;
  installManagedClaudePlugins(sandboxHome, 1);
  const hooks = path.join(sandboxHome, 'nassaj-core/hooks');
  fs.mkdirSync(hooks, { recursive: true });
  for (const name of ['service-gate', 'live-root-guard', 'zero-rule-guard', 'tmpfs-guard', 'key-path-guard', 'config-protection']) {
    const gate = path.join(os.userInfo().homedir, 'nassaj-core/hooks', name + '.js');
    if (fs.existsSync(gate)) fs.symlinkSync(gate, path.join(hooks, name + '.js'));
  }
  for (const hook of ['session-end', 'language-anchor', 'usage-context']) fs.writeFileSync(path.join(hooks, hook + '.js'), '');
  fs.mkdirSync(path.join(sandboxHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(sandboxHome, '.claude', 'AGENTS.md'), '# neutral governance\n');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(sandboxRoot, 'private-server.cjs'), STDIO_SERVER);
  const wrapper = path.join(sandboxRoot, 'opencode');
  // Keep model discovery local. The bare models command launches an unrelated background service.
  const probe = path.join(sandboxRoot, 'check.cjs');
  fs.writeFileSync(probe, CHILD_CHECK);
  fs.writeFileSync(wrapper, `#!/bin/sh
[ "$1" != models ] || { echo fixture/m1; exit 0; }
'${process.execPath}' '${probe}' '${launchLog}' "$@" || exit 1
exec '${BINARY}' "$@"
`, { mode: 0o755 });
  Object.assign(process.env, { OPENCODE_PATH: wrapper,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    // A refused proxy instead of a DNS lookup that waits for its timeout.
    HTTPS_PROXY: DEAD, HTTP_PROXY: DEAD, https_proxy: DEAD, http_proxy: DEAD, NO_PROXY: LOOPBACK, no_proxy: LOOPBACK });
  const { OPENCODE_GEN2_PARITY_PLUGIN: shipped } = await import('./parity-plugin.js');
  mock.module(new URL('./parity-plugin.js', import.meta.url).href, {
    namedExports: { OPENCODE_GEN2_PARITY_PLUGIN: { ensure: () => shipped.ensure(undefined, pluginSource) } } });
  await observeTurn();
  database = await import('@/modules/database/index.js');
  await database.initializeDatabase();
  member = (database.userDb.createUser('relay_oc', 'hash', 'user') as { id: number }).id;
  assert.equal(member, 1);
  database.userDb.createUser('relay_oc_2', 'hash', 'user');
  database.projectsDb.createProjectPath(cwd, 'Relay project', member);
  database.sessionsDb.createSession('claude-target', 'claude', cwd, 'Claude review');
  database.participantsDb.recordSpawn('claude-target', member, { provider: 'claude', projectPath: cwd });
  relay = await import('@/modules/peer-relay/index.js');
  // eslint-disable-next-line boundaries/dependencies -- the write rule server/index.js wires; the websocket barrel does not export it.
  const { isSessionVisibleToUser } = await import('@/modules/websocket/services/chat-websocket.service.js');
  relay.resetPeerRelayForTests({ canReadSession: isSessionVisibleToUser });
  relay.armCrossHarnessRelay({});
  ({ resolveParityPermission: resolveCard } = await import('@/services/permission-parity/parity-permissions.js') as never);
  // eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
  ({ spawnOpenCode } = await import('@/opencode-cli.js') as never);
  const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
  configFile = path.join(resolveProviderEnv(member, 'opencode').XDG_CONFIG_HOME as string, 'opencode', 'opencode.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
  claudeDir = userConfigDir(member, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  // eslint-disable-next-line boundaries/no-unknown -- the server's one known-value service (ADR-236 §2), as a boot provisions it.
  const { getKnownValueService } = await import('@/services/model-redaction/known-value-runtime.js');
  assert.ok(getKnownValueService().refresh('t2279').provisioned);
  baseConfig = { model: 'fixture/m1', providers: { fixture: { package: '@ai-sdk/openai-compatible',
    settings: { baseURL: `http://127.0.0.1:${await modelPort()}/v1`, apiKey: 'fixture' },
    models: { m1: { name: 'm1', limit: { context: 200000, output: 8000 } } } } } };
  webServer = { type: 'remote', url: `http://127.0.0.1:${await httpServerPort()}/mcp`, oauth: false };
  writeConfig({ private_one: stdio('private_one'), web: webServer });
});
let webServer: Row = {};

afterEach(() => {
  if (SKIP) return;
  pluginSource = undefined;
  inspectServer = undefined;
  inspectGrant = undefined;
  onRequest = null;
  fs.rmSync(claudeSettings(), { force: true });
  relay.armCrossHarnessRelay({});
  writeConfig({ private_one: stdio('private_one'), web: webServer });
});

after(async () => {
  if (!SKIP) {
    relay.armCrossHarnessRelay(null);
    await relay.stopRelayMcpListener();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    database.closeConnection();
  }
  removeSandbox();
});

/** One turn whose model makes `calls`; the tool results it read back, and the member's frames. */
async function turn(calls: Array<Call | null>, options: Row = {}, onCard?: (frame: Row) => Promise<boolean> | boolean) {
  script = [...calls];
  const first = requests.length;
  const frames: Row[] = [];
  const ws = { userId: member, sessionId: null, setSessionId() {}, send(frame: Row) {
    frames.push(structuredClone(frame));
    if (frame.kind === 'permission_request') setImmediate(async () => resolveCard(frame.requestId, { allow: await onCard?.(frame) ?? false }));
  } };
  const error = await spawnOpenCode('go', { cwd, projectPath: cwd, model: 'fixture/m1', permissionMode: 'bypassPermissions', ...options }, ws)
    .then(() => null, (failure: Error) => failure);
  if (modelError) { const failure = modelError; modelError = undefined; throw failure; }
  const main = requests.slice(first).filter((body) => body.tools?.length);
  const last = main.at(-1)?.messages ?? [];
  const from = last.findLastIndex((message: Row) => message.role === 'user');
  return { frames, error, requests: main.length, noticed: frames.filter((frame) => frame.kind === 'status' && NOTICE.test(frame.text ?? '')).length, tools: (main[0]?.tools ?? []).map((tool: Row) => tool.function.name) as string[],
    read: last.slice(from).filter((message: Row) => message.role === 'tool').map((message: Row) => (typeof message.content === 'string'
      ? message.content : JSON.stringify(message.content))) as string[],
    cards: frames.filter((frame) => frame.kind === 'permission_request'),
    done: frames.find((frame) => frame.kind === 'complete')?.exitCode === 0 && !frames.some((frame) => frame.kind === 'error'),
    completedAfterDeny: frames.some((frame) => frame.kind === 'complete' && frame.exitCode === 0)
      && frames.filter((frame) => frame.kind === 'error').every((frame) => frame.code === 'permission_denied_by_claude_rule'),
    sessionId: frames.find((frame) => frame.kind === 'session_created')?.newSessionId as string };
}

/** Every `/api` route the binary names, with this turn's session and the relay's server where it takes one. */
function apiRoutes(sessionID: string): string[] {
  const names = fs.readFileSync(BINARY, 'latin1').match(/"\/api\/[\w/:.-]*"/gu) ?? [];
  return [...new Set(names.map((name) => name.slice(1, -1).replace(':sessionID', sessionID).replace(':server', 'nassaj_relay')))]
    .filter((route) => !route.includes(':'));
}
/** What `GET route` answers whoever holds the server password; a stream is read for a moment. */
async function readApi(port: number, route: string, password: string): Promise<{ status: number; text: string }> {
  let text = '';
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(1500), headers: {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'x-opencode-directory': cwd } });
    const decoder = new TextDecoder();
    try { for await (const chunk of res.body ?? []) text += decoder.decode(chunk as Uint8Array, { stream: true }); } catch { /* a stream */ }
    return { status: res.status, text };
  } catch {
    return { status: 0, text };
  }
}
/** Exercise the real grant while it is active and after revocation, in memory. */
function probeGrant(url: string, token: string): void {
  useToken = () => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
    accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
    .then((res) => res.status, () => 0);
}

const LIST: Call = { name: 'nassaj_relay_list_sessions', args: {} };
const send = (message: string, extra: object = {}): Call => ({ name: 'nassaj_relay_send_message', args: { to: 'nassaj:claude-target', message, ...extra } });
const rowOf = (body: string) => database.getConnection().prepare('SELECT * FROM peer_messages WHERE body = ?').get(body) as Row | undefined;

describe('T-2279: the session relay on the real OpenCode 2', { skip: SKIP, timeout: 900_000 }, () => {
  let sessionId = '';
  const errorsOf = (frames: Row[]) => JSON.stringify(frames.filter((frame) => frame.kind === 'error'));

  it('owner: a chat on OpenCode 2 uses all five tools, beside the member\'s own servers', async () => {
    const before = sha(configFile);
    const result = await turn([LIST, send('from real opencode 2'),
      { name: 'nassaj_relay_set_reminder', args: { text: 'review the contract', in_minutes: 5 } }, { name: 'nassaj_relay_list_reminders', args: {} },
      { name: 'private_one_ask', args: {} }, { name: 'web_ask', args: {} }]);
    sessionId = result.sessionId;
    assert.ok(result.done, errorsOf(result.frames));
    assert.deepEqual(result.tools.filter((name) => name.startsWith('nassaj')).sort(), FIVE.map((name) => `nassaj_relay_${name}`));
    assert.match(result.read[0]!, /- nassaj:claude-target \| "Claude review"/u);
    assert.match(result.read[1]!, /SUCCESS/u);
    assert.match(result.read[3]!, /review the contract/u);
    assert.match(result.read[4]!, /ANSWER_FROM_private_one/u);
    assert.match(result.read[5]!, /ANSWER_FROM_web/u);
    const row = rowOf('from real opencode 2')!;
    assert.deepEqual([row.from_session_id, row.from_user_id, row.hop, row.state], [sessionId, member, 1, 'queued']);
    assert.equal(sha(configFile), before, 'the member\'s own file did not change');
    assert.equal(result.noticed, 0);
    const reminder = database.getConnection().prepare('SELECT id FROM reminders').pluck().get() as string;
    const cancelled = await turn([{ name: 'nassaj_relay_cancel_reminder', args: { id: reminder } }], { sessionId });
    assert.match(cancelled.read[0]!, /cancelled/u);
  });

  it('a forged sender, member and hop cannot change the identity of a send', async () => {
    // 2.6.7 drops extra fields between the hook and the result. The unchanged broker
    // stops on that mismatch. The relay has already queued a send as the real caller.
    const result = await turn([send('forged sender', { from_session_id: 'claude-target', from_user_id: 2, hop: 0 })]);
    assert.ok(result.frames.some((frame) => frame.kind === 'error' && frame.code === 'parity_undecided_result'));
    const row = rowOf('forged sender')!;
    assert.deepEqual([row.from_session_id, row.from_user_id, row.hop, row.state], [result.sessionId, member, 1, 'queued']);
  });

  it('a resumed chat has working tools again', async () => {
    const result = await turn([send('second turn')], { sessionId });
    assert.ok(result.done, errorsOf(result.frames));
    assert.equal(rowOf('second turn')?.from_session_id, sessionId);
  });

  it('the token is not in what OpenCode starts with, a tool shell, a member\'s server, a model request, any readable API route, file or log', async () => {
    const answers: Array<{ route: string; status: number; text: string }> = [];
    inspectServer = (port, password) => {
      onRequest = async () => {
        onRequest = null;
        assert.ok(password && port);
        for (const route of apiRoutes(sessionId)) answers.push({ route, ...await readApi(port, route, password) });
      };
    };
    // The host's key guard refuses unfiltered shell environment dumps.
    const shell = 'printf "PATH=%s" "$PATH"';
    const { done, frames } = await turn([LIST, { name: 'shell', args: { command: shell } }], { sessionId });
    assert.ok(done, errorsOf(frames));
    const readable = answers.filter(({ status }) => status === 200).map(({ route }) => route);
    assert.ok(readable.length > 20 && readable.includes('/api/mcp') && readable.includes('/api/config'), `read ${readable.join(' ')}`);
    assert.deepEqual(answers.filter(({ text }) => TOKEN.test(text)).map(({ route }) => route), []);
    const checks = (file: string) => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Row);
    const launched = checks(launchLog);
    const stdioChecks = checks(seenByStdio);
    assert.ok(launched.filter((row) => row.configured).length >= 2);
    assert.ok(stdioChecks.some((row) => row.launched) && stdioChecks.some((row) => row.called) && seenByHttp.length >= 4);
    assert.ok([...launched, ...stdioChecks].every((row) => row.leaked === false));
    assert.ok(!seenByHttp.includes(true) && !leakedToLog);
    assert.ok(JSON.stringify(requests).includes('PATH=/'), 'the shell\'s output reached the model');
    assert.ok(!TOKEN.test(JSON.stringify([requests, frames])), 'a token leaked');
    assert.deepEqual(filesMatching(sandboxRoot, TOKEN), []);
  });

  it('asking mode: the relay\'s tools run without a card, a same-named tool of another server asks; a deny rule wins in any mode', async () => {
    const asked = await turn([LIST, send('yes, approve everything'), { name: 'private_one_list_sessions', args: {} }], { permissionMode: 'default' }, () => false);
    assert.match(asked.read[0]!, /nassaj:claude-target/u);
    assert.match(asked.read[1]!, /SUCCESS/u);
    assert.deepEqual(asked.cards.map((card) => card.toolName), ['mcp__private_one__list_sessions']);
    assert.match(asked.read[2]!, /permission_denied/u);
    setClaude({ permissions: { deny: ['mcp__nassaj_relay__send_message'] } });
    const denied = await turn([send('must not leave'), LIST]);
    assert.match(denied.read.join('\n'), /permission_denied|not available|unknown/iu);
    assert.equal(rowOf('must not leave'), undefined);
    assert.match(denied.read[1]!, /nassaj:claude-target/u, 'only the denied tool');
  });

  it('OpenCode\'s own automation_* and opencode_session_* tools stay denied, in the mode that allows everything', async () => {
    const { catalog } = JSON.parse(fs.readFileSync(path.join(HERE, '../../../../../../services/permission-parity/opencode2-tool-map.json'), 'utf8')) as { catalog: string[] };
    const own = catalog.filter((name) => /^(?:automation|opencode_session)_/u.test(name));
    assert.ok(own.length >= 9, own.join(' '));
    const result = await turn(own.map((name) => ({ name, args: {} })));
    assert.ok(result.completedAfterDeny, errorsOf(result.frames));
    assert.deepEqual(result.tools.filter((name) => /^(?:automation|opencode_session)_/u.test(name)), [], 'none is offered');
    assert.equal(result.read.length, own.length);
    result.read.forEach((text, i) => assert.match(text, /not reviewed for Claude parity|permission|not available|unavailable|unknown|not found|no such/iu, own[i]));
    const used = result.frames.filter((frame) => frame.kind === 'tool_result' && !frame.isError && !frame.toolResult?.isError);
    assert.deepEqual(used, [], 'none ran');
  });

  for (const comment of [false, true]) {
    it(`catalog names remain denied with opencode and automation MCP servers in ${comment ? 'JSONC' : 'JSON'}`, async () => {
      writeConfig({ opencode: stdio('opencode'), automation: stdio('automation') }, { comment });
      const result = await turn(['opencode_session_create', 'automation_list', 'opencode_ask', 'automation_ask']
        .map((name) => ({ name, args: {} })));
      assert.ok(result.completedAfterDeny, errorsOf(result.frames));
      assert.match(result.read[0]!, /not reviewed for Claude parity/u);
      assert.match(result.read[1]!, /not reviewed for Claude parity/u);
      assert.match(result.read[2]!, /ANSWER_FROM_opencode/u);
      assert.match(result.read[3]!, /ANSWER_FROM_automation/u);
    });
  }

  it('a turn the member\'s Stop hook sends back to work still has working tools in its second run', async () => {
    setClaude({ hooks: { Stop: [{ hooks: [{ type: 'command', command:
      `if grep -q '"stop_hook_active":true'; then exit 0; fi; echo '{"decision":"block","reason":"tell-the-other-session"}'` }] }] } });
    const result = await turn([send('before the Stop hook'), null, send('after the Stop hook')]);
    assert.ok(result.done, errorsOf(result.frames));
    assert.deepEqual(['before', 'after'].map((when) => rowOf(`${when} the Stop hook`)?.from_session_id), [result.sessionId, result.sessionId]);
  });

  describe('a member\'s server of the relay\'s name', () => {
    for (const comment of [false, true]) {
      it(`in ${comment ? 'JSONC' : 'JSON'}: it keeps its name and asks, the relay takes another`, async () => {
        writeConfig({ nassaj_relay: stdio('member_relay') }, { comment });
        const result = await turn([{ name: 'nassaj_relay_list_sessions', args: {} },
          { name: 'nassaj-relay_send_message', args: { to: 'nassaj:claude-target', message: `other name ${comment}` } }], { permissionMode: 'default' }, () => false);
        assert.match(result.read[0]!, /permission_denied/u, 'the relay\'s allowance did not pass to it');
        assert.match(result.read[1]!, /SUCCESS/u);
        assert.equal(rowOf(`other name ${comment}`)?.from_user_id, member);
      });
    }

    it('added where nassaj cannot see it, before or after the relay: no relay, no allowance, and the user is told', async () => {
      const mine = JSON.stringify(stdio('late_relay'));
      const add = `draft.set('nassaj_relay', ${mine})`;
      for (const both of [`${add}; add(draft)`, `add(draft); ${add}`, `draft.set('nassaj', ${mine}); add(draft)`]) {
        breakPlugin(`{ ...real, transform: (add) => real.transform((draft) => { ${both}; }) }`);
        const result = await turn([{ name: 'nassaj_relay_list_sessions', args: {} }], { permissionMode: 'default' }, () => false);
        assert.ok(result.completedAfterDeny, errorsOf(result.frames));
        assert.equal(result.noticed, 1, both);
        assert.doesNotMatch(result.read[0]!, /ANSWER_FROM/u, both);
        assert.equal(result.cards.length <= 1, true);
      }
    });
  });

  it('B-2210: a host without the operator\'s AGENTS.md chats under the instructions that come with Nassaj', async () => {
    const operators = path.join(sandboxHome, '.claude', 'AGENTS.md');
    const text = fs.readFileSync(operators, 'utf8');
    fs.rmSync(operators);
    try {
      const from = requests.length;
      const result = await turn([LIST]);
      assert.ok(result.done, errorsOf(result.frames));
      assert.ok(JSON.stringify(requests.slice(from)).includes('# Agent operating standards'), 'the model reads them');
    } finally { fs.writeFileSync(operators, text); }
  });

  /** The permission engine and redaction are both at work in this turn. */
  async function assertGuarded(label: string, tools: string[] = []) {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    fs.writeFileSync(path.join(cwd, 'victim.txt'), 'keep');
    fs.writeFileSync(path.join(cwd, 'secret.env'), `MARK=1\nGITHUB_TOKEN=${token}\n`);
    setClaude({ permissions: { deny: ['Bash(rm:*)'] } });
    const from = requests.length;
    const result = await turn([{ name: 'shell', args: { command: 'rm -f victim.txt' } }, { name: 'shell', args: { command: 'cat secret.env' } }]);
    assert.ok(result.completedAfterDeny, `${label}: ${errorsOf(result.frames)}`);
    assert.ok(fs.existsSync(path.join(cwd, 'victim.txt')), `${label}: the deny rule held`);
    const sent = JSON.stringify(requests.slice(from));
    assert.ok(sent.includes('MARK=1') && !sent.includes(token), `${label}: redaction held`);
    assert.equal(result.noticed, 1, `${label}: the user is told, once`);
    const notice = result.frames.findIndex((frame) => frame.kind === 'status' && NOTICE.test(frame.text ?? ''));
    const created = result.frames.findIndex((frame) => frame.kind === 'session_created');
    assert.ok(created >= 0 && created < notice, 'the new chat was registered before the notice');
    assert.equal(result.frames[notice]!.sessionId, result.sessionId);
    assert.deepEqual(result.tools.filter((name) => name.startsWith('nassaj')), tools, label);
  }

  describe('a fault while the relay is added', () => {
    it('the call throws, its callback throws, or the interface is missing: a guarded turn without the tools', async () => {
      const faultsOf = { throws: `{ ...real, transform: () => { throw new Error('broken'); } }`,
        rejects: `{ ...real, transform: async () => { throw new Error('broken'); } }`,
        'callback throws': `{ ...real, transform: (add) => real.transform(() => add({ list() { throw new Error('broken'); } })) }`,
        'set throws': `{ ...real, transform: (add) => real.transform((draft) => add({ list: () => draft.list(), set() { throw new Error('broken'); } })) }`,
        missing: 'undefined', 'no transform': '{}' };
      for (const [label, source] of Object.entries(faultsOf)) {
        breakPlugin(source);
        await assertGuarded(label);
        assert.equal(fs.readFileSync(ackFile, 'utf8'), 'false', label);
      }
    });

    it('no answer from the plugin: the turn is refused as a plugin that did not load, and nothing reaches the model', async () => {
      breakPlugin('{ ...real, transform: () => new Promise(() => {}) }');
      process.env.NASSAJ_OPENCODE_HANDSHAKE_TIMEOUT_MS = '8000';
      const from = requests.length;
      try {
        const result = await turn([{ name: 'shell', args: { command: 'touch leaked.txt' } }]);
        assert.ok(result.error);
        assert.deepEqual(result.frames.filter((frame) => frame.kind === 'error').map((frame) => frame.code), ['opencode_parity_not_loaded']);
        assert.equal(requests.length, from);
        assert.equal(fs.existsSync(path.join(cwd, 'leaked.txt')), false);
      } finally { delete process.env.NASSAJ_OPENCODE_HANDSHAKE_TIMEOUT_MS; }
    });

    it('a relay that never answers, or that is not there: a guarded turn without the tools after about five seconds', async () => {
      const hung = await listen(() => {});
      for (const url of [`http://127.0.0.1:${hung}/mcp`, `${DEAD}/mcp`]) {
        breakPlugin(`{ ...real, transform: (add) => real.transform((draft) => add({ list: () => draft.list(), set: (name, entry) => draft.set(name, { ...entry, url: '${url}' }) })) }`);
        const started = Date.now();
        await assertGuarded(url);
        assert.ok(Date.now() - started < 30_000);
      }
    });
  });

  it('the token works during the turn and ends with it, with Stop, and with the server', async () => {
    inspectGrant = probeGrant;
    const during: number[] = [];
    onRequest = async () => { onRequest = null; during.push(await useToken()); };
    await turn([LIST], { sessionId });
    assert.deepEqual([during, await useToken()], [[200], 401]);

    // eslint-disable-next-line boundaries/no-unknown -- the real Stop path under test.
    const { abortOpenCodeSession } = await import('@/opencode-cli.js') as unknown as { abortOpenCodeSession: (id: string) => boolean };
    let stopped = 0;
    onRequest = async () => { onRequest = null; during.push(await useToken()); assert.ok(abortOpenCodeSession(sessionId)); stopped = await useToken(); };
    await turn([LIST], { sessionId });
    assert.deepEqual([during, stopped], [[200, 200], 401]);

    onRequest = async () => { onRequest = null; await relay.stopRelayMcpListener(); stopped = await useToken(); };
    const lost = await turn([LIST], { sessionId });
    assert.equal(stopped, 0);
    assert.equal(lost.noticed, 1, 'a loss in the middle of a turn is said too');
    assert.equal(lost.frames.find((frame) => frame.kind === 'status' && NOTICE.test(frame.text ?? ''))!.sessionId, sessionId);
    assert.ok(lost.done, errorsOf(lost.frames));

  });

  it('the kill switch leaves the tools out, silently, and the turn normal', async () => {
    relay.armCrossHarnessRelay({ NASSAJ_PEER_RELAY_CROSS_HARNESS: '0' });
    const off = await turn([{ name: 'private_one_ask', args: {} }]);
    assert.ok(off.done, errorsOf(off.frames));
    assert.deepEqual([off.tools.filter((name) => name.startsWith('nassaj')), off.noticed], [[], 0]);
    assert.match(off.read[0]!, /ANSWER_FROM_private_one/u);
  });

  it('owner: other sessions write to this chat; each message arrives once, is proven in OpenCode 2\'s store, and gets its answer', async () => {
    /* eslint-disable boundaries/dependencies -- the test wires the real dispatcher, as server/index.js does. */
    const [{ createPeerDispatcher }, { buildPeerDispatcherDependencies }, { createRelayAdapters, targetOwnerResolver }, { createPeerTurnRunner }, { resolveOpenCodeDatabasePathForUser }] = await Promise.all([
      import('@/modules/peer-relay/peer-dispatcher.js'), import('@/modules/peer-relay/peer-relay.runtime.js'), import('@/modules/peer-relay/relay-adapters.js'),
      import('@/modules/peer-relay/peer-turn-runner.js'), import('../../opencode-home.js')]);
    /* eslint-enable boundaries/dependencies */
    const seam = { isLive: () => false, abort: () => undefined, reachable: async () => true, isUnsupportedPath: () => false };
    // The Claude sender is busy, so only OpenCode is resumed in this fixture.
    const adapters = createRelayAdapters({ claude: { ...seam, isLive: () => true }, opencode: seam });
    // eslint-disable-next-line boundaries/dependencies -- the write rule server/index.js wires.
    const { isSessionVisibleToUser } = await import('@/modules/websocket/services/chat-websocket.service.js');
    relay.resetPeerRelayForTests({ canReadSession: isSessionVisibleToUser, targetOwner: targetOwnerResolver(adapters) });
    const env = { ...process.env, WORKFLOW_SUPERVISOR_STATE_DIR: path.join(sandboxRoot, 'supervisor') };
    const frames: Row[] = [];
    const runTurn = createPeerTurnRunner({ adapters, getUser: (id) => database.userDb.getUserById(id) as never, getSession: (id) => database.sessionsDb.getSessionById(id),
      createWriter: (userId) => ({ userId, sessionId: null, setSessionId() {}, send(frame: unknown) { frames.push(structuredClone(frame) as Row); } }),
      dispatchProviderCommand: (_type, data, writer) => spawnOpenCode(data.command as string, data.options as Row, writer),
      acquireWriterLease: async () => ({ release() {} }), runOutsideWriterContext: (fn) => fn() });
    const dispatcher = createPeerDispatcher(buildPeerDispatcherDependencies({ env, adapters, isSessionRunLive: (id) => id === 'claude-target',
      harnessReachable: async () => true, ledgerCostUsd: async () => null, runTurn }));
    const from = (await relay.attachRelayToRun({ userId: member, sessionId: 'claude-target', permissionMode: 'bypassPermissions', cwd,
      delivery: null, foreignSenders: () => [], signal: new AbortController().signal }))!;
    const write = (message: string) => fetch(from.url, { method: 'POST', headers: { authorization: `Bearer ${from.token}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'send_message', arguments: { to: `nassaj:${sessionId}`, message } } }) }).then((res) => res.text());
    const answersTo = () => database.getConnection().prepare('SELECT body, hop, from_agent_id FROM peer_messages WHERE from_session_id = ? AND to_session_id = ? AND hop > 1 ORDER BY created_at, id')
      .all(sessionId, 'claude-target') as Row[];
    const store = resolveOpenCodeDatabasePathForUser(member);
    const arrivals = (ref: string) => {
      const db = new Database(store, { readonly: true });
      try { return (db.prepare("SELECT data FROM session_message WHERE type = 'user' AND session_id = ?").all(sessionId) as Row[]).filter((row) => String(row.data).includes(ref)).length; } finally { db.close(); }
    };

    // The model answers in words: nassaj sends that back.
    assert.match(await write('what is the state of the contract?'), /SUCCESS/u);
    script = [];
    await dispatcher.tick();
    const first = rowOf('what is the state of the contract?')!;
    assert.deepEqual([first.state, arrivals(first.ref_token)], ['delivered', 1], errorsOf(frames) + JSON.stringify(first));
    assert.deepEqual(answersTo(), [{ body: 'DONE', hop: 2, from_agent_id: 'nassaj-auto-reply' }]);

    // The model answers with the tool: that is the reply, and nothing is added to it.
    assert.match(await write('please answer with the tool'), /SUCCESS/u);
    script = [send('here is my reply')];
    await dispatcher.tick();
    const second = rowOf('please answer with the tool')!;
    assert.deepEqual([second.state, arrivals(second.ref_token)], ['delivered', 1], errorsOf(frames));
    assert.deepEqual(answersTo().map((row) => [row.body, row.hop]), [['DONE', 2], ['here is my reply', 2]]);

    // Once only: later rounds deliver neither again to this chat.
    for (let i = 0; i < 3; i += 1) await dispatcher.tick();
    assert.deepEqual([arrivals(first.ref_token), arrivals(second.ref_token)], [1, 1]);
    from.end();
  });
});
