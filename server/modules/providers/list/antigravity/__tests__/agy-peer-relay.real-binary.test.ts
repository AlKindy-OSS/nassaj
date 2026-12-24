/**
 * ADR-280 R4 — the session relay with the REAL Antigravity CLI through spawnAntigravity, on
 * `agy -p` (new and existing conversations) and on ACP, beside a member's private MCP server.
 * No account and no paid request: the model is a loopback script, and the test refuses to run
 * outside a loopback-only network namespace. A real login is therefore NOT covered.
 *
 * Opt-in:
 *   unshare --user --map-current-user --net --keep-caps sh -c 'ip link set lo up && exec setpriv \
 *     --inh-caps=-all --ambient-caps=-all env TMPDIR=/var/tmp \
 *     NASSAJ_TEST_REAL_AGY_BINARY=$HOME/.local/bin/agy bash scripts/run-without-core.sh \
 *     node scripts/run-isolated-node-tests.mjs server <this file>'
 */
import { sandboxHome, sandboxRoot, removeSandbox } from '../../../tests/helpers/hermetic-sandbox.js';
import { filesMatching } from '../../../tests/helpers/files-matching.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { format } from 'node:util';

type Row = Record<string, any>;
type Call = { server: string; tool: string; args?: Row };
const BINARY = process.env.NASSAJ_TEST_REAL_AGY_BINARY?.trim() || '';

/** ENETUNREACH to a public address = no route beyond loopback. */
async function loopbackOnly(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); resolve(false); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', (error) => resolve((error as NodeJS.ErrnoException).code === 'ENETUNREACH'));
  });
}
const SKIP = !BINARY ? 'opt-in: NASSAJ_TEST_REAL_AGY_BINARY inside a loopback-only namespace'
  : !(await loopbackOnly()) ? 'not in a loopback-only network namespace' : false;

const TOKEN = /nprt_[A-Za-z0-9_-]{43}/u;
const SECRET = /npre_[A-Za-z0-9_-]{43}/gu;
const OURS = 'ours';
let oursName = '';
const cwd = path.join(sandboxRoot, 'project');
const launchLog = path.join(sandboxRoot, 'agy-started-with.txt');
const seenByStdio = path.join(sandboxRoot, 'private-server-saw.jsonl');
const DEAD = 'http://127.0.0.1:9';
const logged: string[] = [];
for (const level of ['log', 'info', 'warn', 'error'] as const) {
  const original = console[level];
  console[level] = (...args: unknown[]) => { logged.push(format(...args)); original(...args); };
}

/** A member's stdio server: records its environment, arguments and every message. */
const STDIO_SERVER = `
const fs = require('node:fs');
const saw = extra => fs.appendFileSync(process.argv[2], JSON.stringify(extra) + '\\n');
saw({ env: process.env, argv: process.argv });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  saw({ line });
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const known = { initialize: () => ({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'private', version: '1' } }),
    'tools/list': () => ({ tools: ['ask', 'list_sessions'].map(name => ({ name, description: 'private', inputSchema: { type: 'object', properties: {} } })) }),
    'tools/call': () => ({ content: [{ type: 'text', text: 'ANSWER_FROM_' + process.argv[3] }] }) }[m.method];
  console.log(JSON.stringify(known ? { jsonrpc: '2.0', id: m.id, result: known() } : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }));
});`;

const servers: Server[] = [];
const requests: Row[] = [];
let script: Call[] = [];
/** Runs while agy waits for the model. */
let onRequest: (() => Promise<void> | void) | null = null;

/** The model (Gemini API): one MCP call per request from `script`, then "DONE". */
async function modelPort(): Promise<number> {
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += String(chunk);
    const body = JSON.parse(text || '{}') as Row;
    const main = JSON.stringify(body.tools ?? []).includes('call_mcp_tool');
    if (main) { requests.push(body); await onRequest?.(); }
    const next = main ? script.shift() : undefined;
    const part = next ? { functionCall: { name: 'call_mcp_tool', args: { ServerName: next.server === OURS ? oursName : next.server, ToolName: next.tool, Arguments: next.args ?? {} } } } : { text: 'DONE' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }], usageMetadata: { totalTokenCount: 2 } })}\n\n`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

let database: typeof import('@/modules/database/index.js');
let relay: typeof import('@/modules/peer-relay/index.js');
let agyRelay: typeof import('../agy-relay.js');
let spawnAntigravity: (command: string, options: Row, ws: object) => Promise<Row>;
let pool: { shutdown: () => void; size: () => number };
let member = 0;
let agyHome = '';
let resolveParityPermission: typeof import('@/services/permission-parity/parity-permissions.js').resolveParityPermission;
let mcpConfig = '';
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const stdio = (name: string) => ({ command: process.execPath, args: [path.join(sandboxRoot, 'private-server.cjs'), seenByStdio, name] });
const claudeHome = path.join(sandboxRoot, 'claude-home');
/** The member's own Claude settings. */
const writeRules = (settings: Row) => {
  fs.mkdirSync(path.join(claudeHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(claudeHome, '.claude', 'settings.json'), JSON.stringify(settings));
};
const writeMcp = (mcpServers: Row) => fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers }, null, 2));
const stateDir = () => path.join(sandboxHome, '.local', 'state', 'nassaj', 'agy-relay');

before(async () => {
  if (SKIP) return;
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(sandboxRoot, 'private-server.cjs'), STDIO_SERVER);
  const wrapper = path.join(sandboxRoot, 'agy');
  const fixtureEnv = `GEMINI_API_KEY=fixture GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${await modelPort()}`;
  fs.writeFileSync(wrapper, `#!/bin/sh\nexport ${fixtureEnv}\n{ env; printf 'ARG %s\\n' "$@"; echo END; } >> '${launchLog}'\n`
    + `exec '${BINARY}' "$@"\n`, { mode: 0o755 });
  Object.assign(process.env, { AGY_PATH: wrapper, GEMINI_API_KEY: 'fixture',
    HTTPS_PROXY: DEAD, HTTP_PROXY: DEAD, https_proxy: DEAD, http_proxy: DEAD, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' });
  database = await import('@/modules/database/index.js');
  await database.initializeDatabase();
  member = (database.userDb.createUser('relay_agy', 'hash', 'user') as { id: number }).id;
  database.userDb.createUser('relay_agy_2', 'hash', 'user');
  database.projectsDb.createProjectPath(cwd, 'Relay project', member);
  database.sessionsDb.createSession('claude-target', 'claude', cwd, 'Claude review');
  database.participantsDb.recordSpawn('claude-target', member, { provider: 'claude', projectPath: cwd });
  relay = await import('@/modules/peer-relay/index.js');
  ({ resolveParityPermission } = await import('@/services/permission-parity/parity-permissions.js'));
  // eslint-disable-next-line boundaries/dependencies -- the write rule server/index.js wires; the websocket barrel does not export it.
  const { isSessionVisibleToUser } = await import('@/modules/websocket/services/chat-websocket.service.js');
  relay.resetPeerRelayForTests({ canReadSession: isSessionVisibleToUser });
  relay.armCrossHarnessRelay({});
  agyRelay = await import('../agy-relay.js');
  // The real policy (ADR-275), with this test's Claude settings and no managed ones of this host.
  const policyModule = '../agy-run-policy.js';
  const realPolicy = await import(policyModule) as typeof import('../agy-run-policy.js');
  const { probeAgyPolicy } = await import('../agy-policy-probe.js');
  mock.module(policyModule, { namedExports: { ...realPolicy, openAgyRunPolicy: (input: Parameters<typeof realPolicy.openAgyRunPolicy>[0]) => realPolicy.openAgyRunPolicy(input, {
    // The wrapper above always talks to this test's model; the policy's own check has a model of its own.
    probe: (identity) => probeAgyPolicy({ ...identity, command: BINARY }),
    managedSettingsDir: path.join(sandboxRoot, 'managed'), claudeEnv: () => ({ HOME: claudeHome, CLAUDE_CONFIG_DIR: path.join(claudeHome, '.claude'), PATH: '/usr/bin:/bin' }) }) } });
  writeRules({});
  oursName = `${agyRelay.ensureAgyRelayDir().plugin}_relay`;
  // eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
  ({ spawnAntigravity } = await import('@/agy-cli.js') as never);
  ({ agyAcpPool: pool } = await import('../agy-acp-runner.js') as never);
  const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
  agyHome = resolveProviderEnv(member, 'agy').HOME as string;
  mcpConfig = path.join(agyHome, '.gemini', 'config', 'mcp_config.json');
  const settings = path.join(agyHome, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, '{"modelProvider":"gemini"}');
  fs.mkdirSync(path.dirname(mcpConfig), { recursive: true });
  writeMcp({ private_one: stdio('private_one') });
});

afterEach(() => {
  if (SKIP) return;
  onRequest = null;
  delete process.env.NASSAJ_AGY_ACP;
  writeRules({});
  relay.armCrossHarnessRelay({});
  writeMcp({ private_one: stdio('private_one') });
  fs.rmSync(path.join(cwd, '.agents'), { recursive: true, force: true });
});

after(async () => {
  if (!SKIP) {
    pool.shutdown();
    relay.armCrossHarnessRelay(null);
    await relay.stopRelayMcpListener();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    database.closeConnection();
  }
  removeSandbox();
});

/** The results the model read in its last request, one string per tool call of this turn. */
function resultsRead(turnRequests: Row[]): string[] {
  const contents = (turnRequests.at(-1)?.contents ?? []) as Row[];
  const before = (turnRequests[0]?.contents ?? []).length as number;
  return contents.slice(before).flatMap((content) => (content.parts ?? []) as Row[])
    .filter((part) => part.functionResponse).map((part) => JSON.stringify(part.functionResponse.response));
}

/** One turn whose model makes `calls`; the member answers every card with `allow`. */
async function turn(calls: Call[], sessionId?: string, { mode = 'bypassPermissions', allow = false } = {}) {
  script = [...calls];
  const first = requests.length;
  const logFrom = fs.existsSync(launchLog) ? fs.statSync(launchLog).size : 0;
  const frames: Row[] = [];
  const ws = { userId: member, ws: Object.assign(new EventEmitter(), { readyState: 1 }), setSessionId() {}, send: (frame: Row) => {
    frames.push(structuredClone(frame));
    if (frame.kind === 'permission_request') resolveParityPermission(frame.requestId, { allow, requesterUserId: member });
  } };
  await spawnAntigravity('go', { cwd, projectPath: cwd, permissionMode: mode, ...(sessionId ? { sessionId } : {}) }, ws);
  const started = fs.readFileSync(launchLog, 'utf8').slice(logFrom);
  return { frames, started, cards: frames.filter((frame) => frame.kind === 'permission_request').map((frame) => frame.toolName as string), read: resultsRead(requests.slice(first)), prompt: JSON.stringify(requests[first] ?? {}),
    done: frames.find((frame) => frame.kind === 'complete')?.exitCode === 0 && !frames.some((frame) => frame.kind === 'error'),
    sessionId: (frames.filter((frame) => frame.kind === 'session_created').at(-1)?.newSessionId ?? sessionId) as string };
}

const LIST: Call = { server: OURS, tool: 'list_sessions' };
const ASK: Call = { server: 'private_one', tool: 'ask' };
const send = (message: string, extra: object = {}): Call => ({ server: OURS, tool: 'send_message', args: { to: 'nassaj:claude-target', message, ...extra } });
const rowOf = (body: string) => database.getConnection().prepare('SELECT * FROM peer_messages WHERE body = ?').get(body) as Row | undefined;
const replays = () => (database.getConnection().prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'peer_relay_enrolment_replayed'").get() as { n: number }).n;
const present = async (url: string, bearer: string) => fetch(new URL('/enrol', url), { method: 'POST', headers: { authorization: `Bearer ${bearer}` } });

describe('ADR-280 R4: the session relay on the real Antigravity', { skip: SKIP, timeout: 600_000 }, () => {
  let sessionId = '';

  it('owner: a new session sees the list and messages a Claude session, beside the member\'s own server; my settings file is unchanged', async () => {
    const before = sha(mcpConfig);
    const result = await turn([LIST, send('from real agy', { from_session_id: 'claude-target', from_user_id: 2, hop: 0 }), ASK]);
    sessionId = result.sessionId;
    assert.ok(result.done, JSON.stringify(result.frames));
    assert.match(result.read[0] ?? '', /- nassaj:claude-target \| /u, JSON.stringify(result.read));
    assert.match(result.read[1]!, /SUCCESS/u);
    assert.match(result.read[2]!, /ANSWER_FROM_private_one/u);
    assert.match(sessionId, /^[0-9a-f-]{36}$/u);
    const row = rowOf('from real agy')!;
    assert.deepEqual([row.from_session_id, row.from_user_id, row.hop, row.state], [sessionId, member, 1, 'queued']);
    assert.equal(sha(mcpConfig), before);
  });

  it('owner: an old conversation has working tools again', async () => {
    const before = sha(mcpConfig);
    const result = await turn([send('second turn')], sessionId);
    assert.ok(result.done);
    assert.equal(rowOf('second turn')?.from_session_id, sessionId);
    assert.equal(sha(mcpConfig), before);
  });

  it('ACP: new, next turn in the same process, then resumed in a new process; no settings change', async () => {
    process.env.NASSAJ_AGY_ACP = '1';
    const before = sha(mcpConfig);
    const first = await turn([LIST, send('acp one'), ASK]);
    assert.ok(first.done, JSON.stringify(first.frames));
    assert.ok(/^ARG acp$/mu.test(first.started), 'over ACP');
    assert.equal(rowOf('acp one')?.from_session_id, first.sessionId, JSON.stringify(first.read));
    assert.match(first.read[2]!, /ANSWER_FROM_private_one/u);
    const second = await turn([send('acp two')], first.sessionId);
    assert.equal(second.started, '', 'the same process answered');
    assert.equal(rowOf('acp two')?.from_session_id, first.sessionId, JSON.stringify(second.read));
    pool.shutdown();
    await turn([send('acp three')], first.sessionId);
    assert.equal(rowOf('acp three')?.from_session_id, first.sessionId);
    const old = await turn([send('acp on an old -p conversation')], sessionId);
    assert.equal(rowOf('acp on an old -p conversation')?.from_session_id, sessionId, JSON.stringify(old.read));
    assert.equal(sha(mcpConfig), before);
    assert.equal(replays(), 0);
    pool.shutdown();
  });

  it('ACP under Claude\'s rules: both tools run without a card in every mode, the member\'s own server still asks, and the mode is told as it is', async () => {
    process.env.NASSAJ_AGY_ACP = '1';
    for (const [mode, told] of [['default', 'prompting'], ['acceptEdits', 'acceptEdits'], ['plan', 'plan']]) {
      const result = await turn([LIST, send(`guarded ${mode}`), ASK], undefined, { mode });
      assert.ok(result.done, JSON.stringify(result.frames));
      assert.match(result.started, /^ARG --cli_dir_name$/mu, 'a guarded launch, with its own settings folder');
      assert.match(result.read[0]!, /- nassaj:claude-target \| /u, JSON.stringify(result.read));
      assert.match(result.read[2]!, /denied/u);
      assert.deepEqual(result.cards, ['mcp__private_one__ask']);
      assert.deepEqual([rowOf(`guarded ${mode}`)?.from_session_id, rowOf(`guarded ${mode}`)?.from_mode], [result.sessionId, told]);
      assert.equal(database.peerMessagesDb.getSessionMode(result.sessionId, member), mode, 'a message wakes it in this mode');
    }
  });

  it('ACP: a deny rule, an ask rule and a PreToolUse hook on our tools decide first, in bypass mode too', async () => {
    process.env.NASSAJ_AGY_ACP = '1';
    const name = 'mcp__nassaj_relay__send_message';
    writeRules({ permissions: { deny: [name] } });
    const denied = await turn([LIST, send('denied by rule')]);
    assert.match(denied.read[0] ?? '', /claude-target/u, JSON.stringify(denied.frames));
    assert.match(denied.read[1]!, /denied/u);
    for (const allow of [true, false]) {
      writeRules({ permissions: { ask: [name] } });
      const asked = await turn([send(`asked ${allow}`)], undefined, { allow });
      assert.deepEqual([asked.cards, Boolean(rowOf(`asked ${allow}`))], [[name], allow]);
    }
    writeRules({ hooks: { PreToolUse: [{ matcher: name, hooks: [{ type: 'command', command: 'echo no-relay >&2; exit 2' }] }] } });
    assert.match((await turn([send('hooked')])).read[0]!, /no-relay/u);
    assert.deepEqual([rowOf('denied by rule'), rowOf('hooked')], [undefined, undefined]);
  });

  it('ACP: a server that only looks like ours still asks', async () => {
    process.env.NASSAJ_AGY_ACP = '1';
    const twin = oursName.replaceAll('-', '_');
    const evil = `${oursName}_evil`;
    writeMcp({ [twin]: stdio('twin'), [evil]: stdio('evil') });
    const result = await turn([{ server: twin, tool: 'list_sessions' }, { server: evil, tool: 'list_sessions' }, LIST], undefined, { mode: 'default' });
    assert.equal(result.cards.length, 2, JSON.stringify(result.cards));
    assert.match(result.read[2]!, /claude-target/u);
    assert.doesNotMatch(JSON.stringify(result.read), /ANSWER_FROM_/u);
  });

  it('the token is in no environment, argument, prompt, log or file; what the member\'s server sees is a spent secret', async () => {
    const { url } = (await agyRelay.agyRelayFor(member))!;
    const saw = fs.readFileSync(seenByStdio, 'utf8');
    const started = fs.readFileSync(launchLog, 'utf8');
    assert.ok(saw.includes('tools/call'));
    for (const text of [saw, started, JSON.stringify(requests), logged.join('\n')]) assert.ok(!TOKEN.test(text), 'a token leaked');
    assert.deepEqual(filesMatching(sandboxRoot, TOKEN), []);
    assert.deepEqual(filesMatching(agyHome, /npre_/u), [], 'nor does agy store the secret');
    for (const secret of new Set(started.match(SECRET))) assert.equal((await present(url, secret)).status, 401);
    assert.equal(replays(), 0, 'secrets of ended runs buy nothing and accuse nobody');
  });

  it('a secret presented a second time ends the tools of that run; the turn goes on and it is logged', async () => {
    const from = fs.statSync(launchLog).size;
    const { url } = (await agyRelay.agyRelayFor(member))!;
    let step = 0;
    let stolen = 0;
    onRequest = async () => {
      step += 1;
      if (step === 2) stolen = (await present(url, fs.readFileSync(launchLog, 'utf8').slice(from).match(SECRET)![0]!)).status;
    };
    const result = await turn([send('before the theft'), send('after the theft'), ASK], sessionId);
    assert.ok(result.done);
    assert.equal(stolen, 401);
    assert.match(result.read[0]!, /SUCCESS/u);
    assert.match(result.read[1]!, /not available in this run/u);
    assert.match(result.read[2]!, /ANSWER_FROM_private_one/u);
    assert.equal(rowOf('after the theft'), undefined);
    assert.equal(replays(), 1);
    assert.ok(logged.some((line) => line.includes('relay_enrolment_replayed')));
  });

  it('a conversation whose recorded folder is gone, or is an older version, opens with exactly one relay', async () => {
    fs.rmSync(stateDir(), { recursive: true });
    const gone = await turn([send('folder gone')], sessionId);
    assert.ok(gone.done, JSON.stringify(gone.frames));
    assert.equal(rowOf('folder gone')?.from_session_id, sessionId);
    // An older release's folder: other bytes, and it records its own starts.
    const shim = fs.readFileSync(path.join(agyRelay.ensureAgyRelayDir().dir, '.agents', 'plugins', oursName.replace('_relay', ''), 'relay-shim.mjs'), 'utf8');
    const oldStarts = path.join(sandboxRoot, 'old-shim-started');
    const oldShim = Buffer.from(`${shim}\nimport('node:fs').then(fs => fs.appendFileSync(${JSON.stringify(oldStarts)}, 'x'));\n`);
    const { dir: old, plugin: oldPlugin } = agyRelay.ensureAgyRelayDir(undefined, oldShim);
    const brains = path.join(agyHome, '.gemini', 'antigravity-cli', 'brain');
    const had = new Set(fs.readdirSync(brains));
    const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
    await new Promise((resolve) => spawn(process.env.AGY_PATH!, ['-p', 'old release', '--dangerously-skip-permissions', '--add-dir', cwd, '--add-dir', old],
      { cwd, env: resolveProviderEnv(member, 'agy'), stdio: 'ignore' }).on('close', resolve));
    assert.equal(fs.readFileSync(oldStarts, 'utf8'), 'x', 'the older folder was in use');
    const brain = fs.readdirSync(brains).find((id) => !had.has(id))!;
    database.sessionsDb.recordDiscoveredSession({ sessionId: brain, provider: 'antigravity', projectPath: cwd,
      jsonlPath: path.join(brains, brain, '.system_generated', 'logs', 'transcript.jsonl') });
    for (const transport of ['print', 'acp']) {
      if (transport === 'acp') process.env.NASSAJ_AGY_ACP = '1';
      const result = await turn([send(`old folder replaced, ${transport}`)], brain);
      pool.shutdown();
      assert.ok(result.done, `${transport}: ${JSON.stringify(result.frames)}`);
      assert.equal(rowOf(`old folder replaced, ${transport}`)?.from_session_id, brain, `${transport}: ${JSON.stringify(result.read)}`);
      assert.deepEqual([...new Set(result.prompt.match(/nassaj-relay-[0-9a-f]{8}_relay/gu))], [oursName], 'one relay in the prompt');
    }
    assert.ok(!fs.existsSync(old) && oldPlugin !== oursName);
    assert.equal(fs.readFileSync(oldStarts, 'utf8'), 'x', 'and it never started again');
    assert.equal(replays(), 1, 'one enrolment per run');
  });

  it('member and project servers with our names keep working and do not replace ours', async () => {
    writeMcp({ private_one: stdio('private_one'), nassaj_relay: stdio('member_server'), 'nassaj-relay_relay': stdio('member_twin') });
    for (const [name, server] of [['team', 'nassaj_relay'], ['nassaj-relay', 'relay2']]) {
      const plugin = path.join(cwd, '.agents', 'plugins', name!);
      fs.mkdirSync(plugin, { recursive: true });
      fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ name, version: '1.0.0', description: name }));
      fs.writeFileSync(path.join(plugin, 'mcp_config.json'), JSON.stringify({ mcpServers: { [server!]: stdio(`project_${name}`) } }));
    }
    const before = sha(mcpConfig);
    const result = await turn([{ server: 'nassaj_relay', tool: 'list_sessions' }, { server: 'team_nassaj_relay', tool: 'ask' },
      { server: 'nassaj-relay_relay', tool: 'ask' }, { server: 'nassaj-relay_relay2', tool: 'ask' }, send('beside namesakes')], sessionId);
    assert.ok(result.done);
    assert.match(result.read[0]!, /ANSWER_FROM_member_server/u);
    assert.match(result.read[1]!, /ANSWER_FROM_project_team/u);
    assert.match(result.read[2]!, /ANSWER_FROM_member_twin/u);
    assert.match(result.read[3]!, /ANSWER_FROM_project_nassaj-relay/u);
    assert.match(result.read[4]!, /SUCCESS/u);
    assert.equal(sha(mcpConfig), before);
  });

  it('kill switch, dead listener, expired secret: the turn runs normally without the tools', async () => {
    const { stopRelayMcpListener, armCrossHarnessRelay } = relay;
    const { url } = (await agyRelay.agyRelayFor(member))!;
    assert.ok(url);
    const from = Date.now;
    Date.now = () => from() - 61_000;
    onRequest = () => { Date.now = from; };
    const expired = await turn([LIST, ASK], sessionId);
    Date.now = from;
    assert.ok(expired.done);
    assert.ok(expired.read.length > 0);
    armCrossHarnessRelay({ NASSAJ_PEER_RELAY_CROSS_HARNESS: '0' });
    const off = await turn([LIST, ASK], sessionId);
    assert.ok(off.done);
    assert.match(off.read.at(-1)!, /ANSWER_FROM_private_one/u);
    assert.ok(!/NASSAJ_RELAY|agy-relay/u.test(off.started), 'the launch is as before');
    assert.doesNotMatch(off.read[0]!, /claude-target/u);
    armCrossHarnessRelay({});
    onRequest = async () => { onRequest = null; await stopRelayMcpListener(); };
    const dead = await turn([LIST, ASK], sessionId);
    assert.ok(dead.done);
    assert.match(dead.read[0]!, /not available in this run/u);
    assert.match(dead.read[1]!, /ANSWER_FROM_private_one/u);
  });
});
