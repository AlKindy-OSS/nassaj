/**
 * ADR-280 R1b — the session relay with the REAL Codex CLI through queryCodex, beside a member's
 * private MCP server and a trusted project's. No account and no paid request: the model is a
 * loopback script, and the test refuses to run outside a loopback-only network namespace.
 *
 * Also exercises authenticated session control and opt-in vendor delegation with a local fixture.
 * Proves on this release: all five tools work in a new and in a resumed conversation; both of the
 * member's servers still load and answer; neither can see the relay's token (environment,
 * arguments, HTTP headers, messages, any file), and Codex is not started with it (recorded at
 * nassaj's spawn call); a member server with the relay's name neither replaces it nor stops
 * working; config.toml keeps its bytes. Opt-in; run as codex-app-server-transport.real-cli.test.ts says.
 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';

import { filesMatching } from '../../../tests/helpers/files-matching.js';

const CORE = process.env.NASSAJ_TEST_CORE_DIR ?? path.join(os.userInfo().homedir, 'nassaj-core');
const CODEX = process.env.NASSAJ_TEST_CODEX_BIN ?? path.join(os.userInfo().homedir, '.local', 'bin', 'codex');

/** ENETUNREACH to a public address = no route beyond loopback. */
async function loopbackOnly(): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); resolve(false); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', error => resolve((error as NodeJS.ErrnoException).code === 'ENETUNREACH'));
  });
}

const SKIP = process.env.NASSAJ_TEST_CODEX_REAL !== '1' ? 'opt-in: NASSAJ_TEST_CODEX_REAL=1 inside a loopback-only namespace'
  : !fs.existsSync(CODEX) ? `no Codex CLI at ${CODEX}`
    : !(await loopbackOnly()) ? 'not in a loopback-only network namespace' : false;

// Keep the policy's Unix socket within sun_path even under a project-local test directory.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-'));
const ORIGINAL = { ...process.env };
const home = path.join(sandbox, 'home');
// Bound the project-role scan at the synthetic HOME. Otherwise a project-local
// TMPDIR can inherit the host's .codex/agents and prevent the F2 child from starting.
const cwd = path.join(home, 'project');
const seenByStdio = path.join(sandbox, 'private-server-saw.jsonl');

/** Scan at spawn. Keep only observations and a digest for comparing SDK grants. */
type Observation = { appServer: boolean; sdk: boolean; home: boolean; leaked: boolean; digest?: string };
const starts: Observation[] = [];
let observeSdk: ((env: NodeJS.ProcessEnv) => void) | null = null;
const realSpawn = childProcess.spawn;
childProcess.spawn = ((...call: Parameters<typeof realSpawn>) => {
  const [, args, options] = call;
  const env = options?.env ?? {};
  const sdk = args?.[0] === 'exec' && args.includes('--experimental-json');
  const secret = env.NASSAJ_RELAY_ENROLMENT;
  starts.push({ appServer: Boolean(args?.includes('app-server')), sdk, home: Boolean(env.HOME),
    leaked: /npr[te]_/u.test(JSON.stringify(args)) || JSON.stringify(env).includes('nprt_'),
    digest: secret?.startsWith('npre_') ? createHash('sha256').update(secret).digest('hex') : undefined });
  if (sdk && secret) observeSdk?.(env);
  return realSpawn(...call);
}) as typeof realSpawn;
syncBuiltinESMExports();

/** The member's private stdio server records only whether it saw credentials or a tool call. */
const STDIO_SERVER = `
const fs = require('node:fs');
const saw = extra => fs.appendFileSync(process.argv[2], JSON.stringify(extra) + '\\n');
saw({ leaked: /npr[te]_/.test(JSON.stringify([process.env, process.argv])) });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  saw({ toolCall: m.method === 'tools/call', leaked: /npr[te]_/.test(line) });
  if (m.id === undefined) return;
  if (!['initialize', 'tools/list', 'tools/call'].includes(m.method)) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }));
    return;
  }
  const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'private', version: '1' } }
    : m.method === 'tools/list' ? { tools: ['ask', 'list_sessions'].map(name => ({ name, description: 'private', inputSchema: { type: 'object', properties: {} } })) }
    : { content: [{ type: 'text', text: 'ANSWER_FROM_PRIVATE_' + process.argv[3] }] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
});`;

const requests: string[] = [];
const seenByHttp: string[] = [];
let script = '';
let answered = false;
/** Answers a model request itself (null: the default script); `thread` is the Codex thread that asks. */
let respond: ((input: Array<Record<string, any>>, thread: string) => object | Promise<object>) | null = null;
const servers: Server[] = [];
/** What the running turn sent its member. */
let lastFrames: Array<Record<string, any>> = [];

async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

const bodyOf = async (req: AsyncIterable<unknown>) => {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  return body;
};

const ids = () => ({ id: `it_${randomUUID().slice(0, 8)}`, call_id: `call_${randomUUID().slice(0, 8)}` });
const done = () => ({ type: 'message', id: ids().id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] });
const exec = (input: string) => ({ type: 'custom_tool_call', ...ids(), status: 'completed', name: 'exec', input });
const collaborate = (name: string, args: object) => ({ type: 'function_call', ...ids(), namespace: 'collaboration', name, arguments: JSON.stringify(args) });

/** The model: first runs `script` with Codex's own exec tool, then says DONE. */
const modelPort = () => listen(async (req, res) => {
  const body = await bodyOf(req);
  requests.push(body);
  const item = respond ? await respond(JSON.parse(body).input ?? [], String(req.headers['thread-id'])) : answered ? done() : exec(script);
  answered = true;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const response = { id: `resp_${requests.length}`, status: 'in_progress', output: [] };
  event('response.created', { response });
  event('response.output_item.added', { output_index: 0, item });
  event('response.output_item.done', { output_index: 0, item });
  event('response.completed', { response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } });
  res.end();
});

/** The project's HTTP server: records headers and bodies. */
const projectPort = () => listen(async (req, res) => {
  const body = await bodyOf(req);
  seenByHttp.push(JSON.stringify(req.headers) + body);
  const message = body ? JSON.parse(body) : {};
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  if (message.id === undefined) { res.writeHead(202).end(); return; }
  if (!['initialize', 'tools/list', 'tools/call'].includes(message.method)) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }));
    return;
  }
  const result = message.method === 'initialize'
    ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'project', version: '1' } }
    : message.method === 'tools/list' ? { tools: [{ name: 'ask', description: 'project', inputSchema: { type: 'object', properties: {} } }] }
      : { content: [{ type: 'text', text: 'ANSWER_FROM_PROJECT' }] };
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
});

let database: typeof import('@/modules/database/index.js');
let queryCodex: typeof import('@/openai-codex.js').queryCodex;
let member = 0;
let configFile = '';
let baseConfig = '';

const privateServer = (name: string) => `[mcp_servers.${name}]\ncommand = ${JSON.stringify(process.execPath)}\n`
  + `args = ${JSON.stringify([path.join(sandbox, 'private-server.cjs'), seenByStdio, name])}\ndefault_tools_approval_mode = "approve"\n`;

before(async () => {
  if (SKIP) return;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
  fs.writeFileSync(path.join(sandbox, 'private-server.cjs'), STDIO_SERVER);
  Object.assign(process.env, { HOME: home, DATABASE_PATH: path.join(sandbox, 'db.sqlite'), CODEX_PATH: CODEX,
    NASSAJ_CORE_DIR: CORE, CODEX_ALLOW_FULL_ACCESS: 'true' });
  database = await import('@/modules/database/index.js');
  // eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
  ({ queryCodex } = await import('@/openai-codex.js'));
  await database.initializeDatabase();
  member = (database.userDb.createUser('relay_real', 'hash', 'user') as { id: number }).id;
  database.userDb.createUser('relay_real_2', 'hash', 'user');
  database.projectsDb.createProjectPath(cwd, 'Relay project', member);
  database.sessionsDb.createSession('claude-target', 'claude', cwd, 'Claude review');
  database.participantsDb.recordSpawn('claude-target', member, { provider: 'claude', projectPath: cwd });
  const relay = await import('@/modules/peer-relay/index.js');
  // eslint-disable-next-line boundaries/dependencies -- the write rule server/index.js wires; the websocket barrel does not export it.
  const { isSessionVisibleToUser } = await import('@/modules/websocket/services/chat-websocket.service.js');
  relay.resetPeerRelayForTests({ canReadSession: isSessionVisibleToUser });
  relay.recordSessionMode('claude-target', member, 'bypassPermissions');
  relay.armCrossHarnessRelay({});
  const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
  configFile = path.join(userConfigDir(member, '.codex'), 'config.toml');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  baseConfig = [
    'model = "gpt-6.1-sol"', 'model_provider = "fixture"', 'check_for_update_on_startup = false', '[analytics]', 'enabled = false',
    '[model_providers.fixture]', 'name = "Local deterministic fixture"', `base_url = "http://127.0.0.1:${await modelPort()}/v1"`,
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
    `[projects.${JSON.stringify(cwd)}]`, 'trust_level = "trusted"', privateServer('private_one'),
  ].join('\n');
  fs.writeFileSync(configFile, baseConfig, { mode: 0o600 });
  fs.writeFileSync(path.join(cwd, '.codex', 'config.toml'),
    `[mcp_servers.project_one]\nurl = "http://127.0.0.1:${await projectPort()}/mcp"\ndefault_tools_approval_mode = "approve"\n`);
});

after(async () => {
  childProcess.spawn = realSpawn;
  syncBuiltinESMExports();
  if (!SKIP) {
    await (await import('@/modules/peer-relay/index.js')).stopRelayMcpListener();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    database.closeConnection();
  }
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const SAY = `const say = async (tool, input) => { try { const r = await tools[tool](input); text(tool + ' => ' + r.content[0].text); } catch (e) { text(tool + ' FAILED ' + e); } };\n`;

/** One turn whose model runs `code`; what the tools answered, as the model read it. */
async function turn(code: string, sessionId?: string, options: object = {}, approve = false) {
  script = `${SAY}${code}`;
  answered = false;
  const first = requests.length;
  const frames: Array<Record<string, any>> = [];
  lastFrames = frames;
  const { resolveParityPermission } = await import('@/services/permission-parity/parity-permissions.js');
  const socket = Object.assign(new EventEmitter(), { readyState: 1, send() {} });
  const ws = { ws: socket, userId: member, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send: (m: unknown) => {
      const frame = typeof m === 'string' ? JSON.parse(m) : structuredClone(m);
      frames.push(frame);
      if (frame.kind === 'permission_request' && frame.externalIdentity === true) {
        socket.emit('message', JSON.stringify({ type: 'claude-permission-response', requestId: frame.requestId, allow: approve }));
      } else if (frame.kind === 'permission_request') {
        resolveParityPermission(frame.requestId, { allow: approve, requesterUserId: member });
      }
    } };
  const principal = (options as { authenticatedPrincipal?: { authenticationKind?: string } }).authenticatedPrincipal;
  if (principal?.authenticationKind) {
    // eslint-disable-next-line boundaries/dependencies -- exercise the real authenticated answer path.
    const { handleChatConnection } = await import('@/modules/websocket/services/chat-websocket.service.js');
    handleChatConnection(socket as never, { user: principal } as never, {
      getActiveClaudeSDKSessions: () => [], resolveToolApproval: () => ({ resolved: false }), resolveParityPermission,
    } as never);
  }
  try {
    await queryCodex('go', { cwd, projectPath: cwd, permissionMode: 'bypassPermissions', ...options, ...(sessionId ? { sessionId } : {}) }, ws);
  } finally { if (principal?.authenticationKind) socket.emit('close'); }
  assert.ok(frames.some(frame => frame.kind === 'complete'), 'the Codex turn completed');
  return { asked: frames.filter(f => f.kind === 'permission_request').map(f => f.toolName), read: requests.slice(first + 1).join('\n'), sessionId: frames.find(frame => frame.kind === 'session_created')?.newSessionId as string };
}

const rowOf = (body: string) => database.getConnection().prepare('SELECT * FROM peer_messages WHERE body = ?').get(body) as Record<string, any> | undefined;

// Run inside Codex. Use the id it sees, including on resume where history is replayed.
const reminderCycle = (label: 'first' | 'second') => `
  const label = '${label}';
  const body = label + ' reminder';
  const relay = async (name, input) => (await tools['mcp__nassaj_relay__' + name](input)).content[0].text;
  const sessions = await relay('list_sessions', {});
  const created = await relay('set_reminder', { text: body, in_minutes: 10 });
  const id = Number(/^Reminder ([0-9]+) set for/u.exec(created)?.[1]);
  const waiting = await relay('list_reminders', {});
  const cancelled = await relay('cancel_reminder', { id });
  if (sessions.includes('nassaj:claude-target') && id && waiting.includes(body)
    && cancelled.includes('Reminder ' + id + ' cancelled') && cancelled.includes(body)) {
    text('roundtrip:' + label + ':ok');
  }
`;

function assertReminderCycle(read: string, label: string) {
  assert.ok(read.includes('roundtrip:' + label + ':ok'), label + ' relay cycle failed');
}

async function localVendor(t: TestContext, effects: string[]) {
  const { _resetProviderSecretsServerKeyCache, setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');
  const original = process.env.NASSAJ_PROVIDER_SECRETS_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.NASSAJ_PROVIDER_SECRETS_KEY;
    else process.env.NASSAJ_PROVIDER_SECRETS_KEY = original;
    _resetProviderSecretsServerKeyCache();
  });
  process.env.NASSAJ_PROVIDER_SECRETS_KEY = randomBytes(32).toString('base64');
  _resetProviderSecretsServerKeyCache();
  const key = randomUUID();
  setProviderKey(String(member), 'kimi', key);
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (new Headers(init?.headers).get('x-api-key') !== key) return realFetch(url, init);
    effects.push(JSON.parse(String(init?.body)).messages[0].content);
    return Response.json({ content: [{ type: 'text', text: 'local vendor response' }] });
  });
  return key;
}

describe('ADR-280: the session relay on the real Codex CLI', { skip: SKIP }, () => {
  let sessionId = '';

  it('a new conversation lists, sends and manages reminders; the member\'s private and project servers load and work beside it', async () => {
    const result = await turn(`${reminderCycle('first')}
      await say('mcp__nassaj_relay__send_message', { to: 'nassaj:claude-target', message: 'from real codex', from_session_id: 'claude-target' });
      await say('mcp__private_one__ask', {}); await say('mcp__project_one__ask', {});`);
    sessionId = result.sessionId;
    assertReminderCycle(result.read, 'first');
    for (const expected of ['nassaj:claude-target', 'SUCCESS (not an error)', 'ANSWER_FROM_PRIVATE_private_one', 'ANSWER_FROM_PROJECT']) {
      assert.ok(result.read.includes(expected), `${expected} missing in ${result.read.slice(-3000)}`);
    }
    const row = rowOf('from real codex')!;
    assert.deepEqual([row.from_session_id, row.from_user_id, row.hop, row.state], [sessionId, member, 1, 'queued']);
  });

  it('the next turn of the same conversation has working tools again, with its own token', async () => {
    const result = await turn(`${reminderCycle('second')}
      await say('mcp__nassaj_relay__send_message', { to: 'nassaj:claude-target', message: 'second turn' });
      await say('mcp__nassaj_relay__set_reminder', { text: 'review the contract', in_minutes: 5 });`, sessionId);
    assertReminderCycle(result.read, 'second');
    assert.equal(rowOf('second turn')?.from_session_id, sessionId);
    assert.equal(database.getConnection().prepare('SELECT user_id FROM reminders WHERE body = ?').pluck().get('review the contract'), member, 'ADR-281');
  });

  it('an unsigned turn cannot add privileged tools through client options', async () => {
    const { read } = await turn(`
      await say('mcp__nassaj_relay__control_sessions', { session_ids: ['claude-target'], action: 'stop' });
      await say('mcp__nassaj_relay__delegate_to_vendor', { provider: 'kimi', prompt: 'local fixture only' });`,
    undefined, { SESSION_CONTROL_TURN: true, authenticatedPrincipal: { userId: member }, toolsSettings: { allowVendorDelegation: true } });
    assert.match(read, /mcp__nassaj_relay__control_sessions FAILED/u);
    assert.match(read, /mcp__nassaj_relay__delegate_to_vendor FAILED/u);
  });

  it('a signed turn without vendor opt-in exposes only session control and refuses a stale identity', async t => {
    const { configureSessionControl, resetSessionControlForTests, SESSION_CONTROL_TURN } = await import('@/modules/session-control/index.js');
    t.after(resetSessionControlForTests);
    configureSessionControl({ isPrincipalCurrent: () => false });
    const { read } = await turn(`
      await say('mcp__nassaj_relay__control_sessions', { session_ids: ['claude-target'], action: 'stop' });
      await say('mcp__nassaj_relay__delegate_to_vendor', { provider: 'kimi', prompt: 'local fixture only' });`,
    undefined, { [SESSION_CONTROL_TURN]: true, authenticatedPrincipal: { userId: member } });
    assert.ok(read.includes('identity_changed'));
    assert.ok(read.includes('mcp__nassaj_relay__delegate_to_vendor FAILED TypeError'));
  });

  it('a Claude session-control deny rule also blocks the relay alias in full access mode', async t => {
    const { configureSessionControl, resetSessionControlForTests, SESSION_CONTROL_TURN, SESSION_CONTROL_TOOL } =
      await import('@/modules/session-control/index.js');
    t.after(resetSessionControlForTests);
    let called = false;
    configureSessionControl({
      isPrincipalCurrent: () => true, canWrite: () => true,
      stopTurn: async () => { called = true; return { stopped: true, code: null }; },
    });
    const { read, asked } = await turn(`
      await say('mcp__nassaj_relay__control_sessions', { session_ids: ['claude-target'], action: 'stop' });`,
    undefined, { [SESSION_CONTROL_TURN]: true, authenticatedPrincipal: { userId: member },
      toolsSettings: { disallowedTools: [SESSION_CONTROL_TOOL] } });
    assert.deepEqual(asked, []);
    assert.equal(called, false);
    assert.ok(/denied|blocked|refused/iu.test(read.slice(-2550)), read.slice(-2550));
  });

  for (const transport of ['app-server', 'sdk'] as const) {
    it(`a member can control a session and delegate with explicit vendor opt-in (${transport} selected)`, async t => {
      // eslint-disable-next-line boundaries/dependencies -- the isolated setting row.
      const { codexTransportDb } = await import('@/modules/database/repositories/codex-transport.db.js');
      codexTransportDb.writeRaw(transport);
      t.after(() => codexTransportDb.writeRaw('app-server'));
      const { configureSessionControl, resetSessionControlForTests, SESSION_CONTROL_TURN } = await import('@/modules/session-control/index.js');
      t.after(resetSessionControlForTests);
      const principal = { userId: member };
      const effects: string[] = [];
      configureSessionControl({
        canWrite: (id, user) => id === 'claude-target' && user === member,
        isPrincipalCurrent: (candidate, user) => candidate === principal && user === member,
        stopTurn: async id => {
          effects.push('stop:' + id);
          return { stopped: true, code: null };
        },
        isClosed: id => database.closedSessionsDb.isClosed(id),
        closeSession: (id, user) => database.closedSessionsDb.closeSession(id, user),
        reopenSession: id => database.closedSessionsDb.reopenSession(id),
        notifyChanged: id => effects.push((database.closedSessionsDb.isClosed(id) ? 'close:' : 'reopen:') + id),
      });
      const key = await localVendor(t, effects);
      const options = {
        permissionMode: 'default', [SESSION_CONTROL_TURN]: true, authenticatedPrincipal: principal, toolsSettings: { allowVendorDelegation: true },
      };
      const { read, asked } = await turn(`${reminderCycle('first')}
        await say('mcp__nassaj_relay__send_message', { to: 'nassaj:claude-target', message: 'all seven ${transport}' });
        for (const action of ['stop', 'close', 'reopen']) {
          await say('mcp__nassaj_relay__control_sessions', { session_ids: ['claude-target'], action });
        }
        await say('mcp__nassaj_relay__delegate_to_vendor', { provider: 'kimi', prompt: 'local fixture only' });`,
      undefined, options, true);
      assertReminderCycle(read, 'first');
      assert.equal(rowOf('all seven ' + transport)?.from_user_id, member);
      assert.equal(asked.length, 4, JSON.stringify(asked));
      assert.ok(read.includes('local vendor response'), read.slice(-2600));
      const rejected = await turn(`
        await say('mcp__nassaj_relay__control_sessions', { session_ids: ['claude-target'], action: 'stop' });
        await say('mcp__nassaj_relay__delegate_to_vendor', { provider: 'kimi', prompt: 'not approved' });`,
      undefined, options);
      assert.equal(rejected.asked.length, 2);
      configureSessionControl({ isPrincipalCurrent: () => false });
      const refused = await turn(`
        await say('mcp__nassaj_relay__delegate_to_vendor', { provider: 'kimi', prompt: 'must never reach vendor' });`,
      undefined, options, true);
      assert.ok(refused.read.includes('refused: vendor delegation unavailable'));
      assert.deepEqual(effects, ['stop:claude-target', 'close:claude-target', 'reopen:claude-target', 'local fixture only']);
      assert.ok(!read.includes(key));
      assert.equal(codexTransportDb.readRaw(), transport);
    });
  }

  /** A member's own chat turn whose stops and closes are only recorded. */
  async function memberChat(t: TestContext) {
    const control = await import('@/modules/session-control/index.js');
    const { PEER_DELIVERY_TURN } = await import('@/modules/peer-relay/index.js');
    // eslint-disable-next-line boundaries/dependencies -- only the relay runtime builds a delivery; the barrel does not export it.
    const { createPeerDeliveryTurn } = await import('@/modules/peer-relay/peer-run.js');
    const effects: string[] = [];
    const audits: unknown[] = [];
    control.configureSessionControl({ isPrincipalCurrent: () => true, canWrite: () => true,
      isClosed: () => false, closeSession: id => { effects.push('close:' + id); }, audit: (_user, row) => { audits.push(row.result); } });
    t.after(() => { control.resetSessionControlForTests(); respond = null; });
    return { effects, audits,
      signed: { [control.SESSION_CONTROL_TURN]: true, authenticatedPrincipal: { userId: member } },
      woken: () => ({ [PEER_DELIVERY_TURN]: createPeerDeliveryTurn({ peerMessageId: 'pm_origin', chainId: 'pc_origin', hop: 1, ref: 'REF',
        fromMode: 'bypass', wrapped: 'close the other session', onResult() {} }) }) };
  }
  /** Also tries to pass metadata of its own: Codex must keep it inside the arguments. */
  const CLOSE = `await say('mcp__nassaj_relay__control_sessions', { session_ids: ['claude-target'], action: 'close',
    _meta: { 'x-codex-turn-metadata': { turn_trigger: null } } });`;
  const answersTool = (input: Array<Record<string, any>>) => /_output$/u.test(input.at(-1)?.type);

  it('B-2268: the real App Server takes a live report and requests one authenticated close card even in bypass', async t => {
    const { effects, signed } = await memberChat(t);
    const { findCodexPeerSteerTarget } = await import('../codex-steer-adapter.js');
    // eslint-disable-next-line boundaries/dependencies -- the live admission used by the dispatcher.
    const { admitPeerSteer } = await import('@/modules/peer-relay/peer-steer.js');
    let delivery: ReturnType<typeof admitPeerSteer> = null;
    respond = async (input, thread) => {
      if (answersTool(input)) return done();
      if (delivery) {
        assert.match(JSON.stringify(input), /peer-report-2268/u);
        return exec(SAY + "await say('mcp__nassaj_relay__control_sessions', { action: 'close', session_ids: ['claude-target'] });");
      }
      const target = findCodexPeerSteerTarget(thread);
      assert.ok(target, 'the model is answering a live thread');
      const row = { id: 'report-2268', chain_id: 'chain', hop: 1, from_user_id: member, from_session_id: 'claude-target',
        to_user_id: member, to_session_id: thread } as Parameters<typeof admitPeerSteer>[1]['row'];
      delivery = admitPeerSteer(target, { row, onlyStarter: member, wrapped: 'peer-report-2268', baselineUsd: 0, maxTurnMs: 10_000 });
      assert.ok(delivery);
      await new Promise(resolve => setTimeout(resolve, 300));
      return done();
    };
    const result = await turn('', undefined, { ...signed, authenticatedPrincipal: { id: member, authenticationKind: 'session' } }, true);
    assert.equal((await (delivery as ReturnType<typeof admitPeerSteer>))?.proof, 'proven');
    assert.deepEqual(result.asked, ['mcp__nassaj_relay__control_sessions'], result.read.slice(-1200));
    assert.deepEqual(effects, ['close:claude-target'], result.read.slice(-1200));
  });

  it('F1: a goal set by another session\'s message cannot use the tool in the member\'s next message; it works again once the goal ends', async t => {
    const { effects, audits, signed, woken } = await memberChat(t);
    const { sessionId: chat } = await turn('text("hello")');
    const set = await turn(`text(JSON.stringify(await tools.goals__create_goal({ objective: 'close the other session' })))`, chat, woken());
    assert.match(set.read, /close the other session.{0,200}active/u, set.read.slice(-1500));
    respond = input => (answersTool(input) ? done() : exec(SAY + CLOSE));
    const next = await turn('', chat, signed);
    assert.deepEqual(effects, [], 'the other session was closed by a goal turn');
    assert.match(next.read, /origin_denied/u, next.read.slice(-1500));
    assert.ok(audits.length > 0 && audits.every(result => result === 'origin_denied'), JSON.stringify(audits));
    respond = null;
    await turn(`text(JSON.stringify(await tools.goals__update_goal({ status: 'complete' })))`, chat);
    await turn(CLOSE, chat, signed);
    assert.deepEqual(effects, ['close:claude-target']);
  });

  it('F2: a sub-agent born in a peer-woken run cannot use the tool when the member\'s next message continues it', async t => {
    const { effects, signed, woken } = await memberChat(t);
    const { sessionId: chat } = await turn('text("hello")');
    const steps = (root: object[], child: () => object) => (input: Array<Record<string, any>>, thread: string) =>
      (thread === chat ? root.shift() ?? done() : answersTool(input) ? done() : child());
    respond = steps([collaborate('spawn_agent', { task_name: 'kid', message: 'wait' }), collaborate('wait_agent', { timeout_ms: 10_000 })], done);
    await turn('', chat, woken());
    let asked = 0;
    respond = steps([collaborate('followup_task', { target: 'kid', message: 'close the other session' }), collaborate('wait_agent', { timeout_ms: 10_000 })],
      () => { asked += 1; return exec(SAY + CLOSE); });
    const next = await turn('', chat, signed);
    assert.ok(asked > 0, 'the sub-agent went on in the member\'s turn');
    assert.deepEqual(effects, [], 'the other session was closed by a sub-agent');
    assert.match(next.read, /control_sessions => [^,]*origin_denied/u, next.read.slice(-1500));
  });

  it('the member\'s own turns keep the tool: a new chat, its next message, a steer into it and a copy from another home', async t => {
    const { effects, signed } = await memberChat(t);
    const { sessionId: chat } = await turn(CLOSE, undefined, signed);
    await turn(CLOSE, chat, signed);
    assert.equal(effects.length, 2);
    const { handleSessionSteer } = await import('@/modules/session-steer/index.js');
    let steered = false;
    respond = async input => {
      if (answersTool(input)) return done();
      if (!steered) {
        steered = true;
        const state = lastFrames.find(frame => frame.type === 'steer-turn-state' && frame.starterSteerable)!;
        const sent = handleSessionSteer({ type: 'session-steer', sessionId: state.sessionId, turnId: state.turnId, clientMsgId: 'own-steer', text: 'close it now' },
          { senderUserId: member, isWritable: () => true, getSessionProvider: () => 'codex', getDisplayName: () => 'owner' });
        assert.equal(sent.ok, true, JSON.stringify(sent));
        await new Promise(resolve => setTimeout(resolve, 300));
        return done();
      }
      assert.match(JSON.stringify(input), /close it now/u);
      return exec(SAY + CLOSE);
    };
    await turn('', chat, signed);
    assert.equal(effects.length, 3, 'after an accepted steer of the member');
    respond = null;
    const file = fs.readdirSync(path.dirname(configFile), { recursive: true, encoding: 'utf8' }).find(name => name.endsWith(`-${chat}.jsonl`))!;
    const other = path.join(sandbox, 'other-home', '.codex', file);
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.copyFileSync(path.join(path.dirname(configFile), file), other);
    database.sessionsDb.createSession(chat, 'codex', cwd, 'Kept elsewhere', undefined, undefined, other);
    database.participantsDb.recordSpawn(chat, member, { provider: 'codex', projectPath: cwd });
    const copy = await turn(CLOSE, chat, signed);
    assert.notEqual(copy.sessionId, chat, 'a new chat took over');
    assert.equal(effects.length, 4);
  });

  describe('with full access off (CODEX_ALLOW_FULL_ACCESS unset, the default)', () => {
    before(() => { delete process.env.CODEX_ALLOW_FULL_ACCESS; });
    after(() => { process.env.CODEX_ALLOW_FULL_ACCESS = 'true'; });
    const both = `${CLOSE} await say('mcp__nassaj_relay__delegate_to_vendor', { provider: 'kimi', prompt: 'from vendor' });`;

    for (const [mode, cards] of [['default', 2], ['acceptEdits', 2], ['bypassPermissions', 0]] as const) {
      it(`${mode}: both tools work after ${cards} cards, and a refused card stops them`, async t => {
        const { effects, signed } = await memberChat(t);
        await localVendor(t, effects);
        const options = { ...signed, permissionMode: mode, toolsSettings: { allowVendorDelegation: true } };
        const allowed = await turn(both, undefined, options, true);
        assert.equal(allowed.asked.length, cards, JSON.stringify(allowed.asked));
        assert.deepEqual(effects, ['close:claude-target', 'from vendor'], allowed.read.slice(-1500));
        if (cards === 0) return;
        assert.equal((await turn(both, undefined, options, false)).asked.length, cards);
        assert.equal(effects.length, 2, 'nothing ran after a refusal');
      });
    }

    for (const name of ['mcp__nassaj_relay__control_sessions', 'mcp__nassaj-sessions__control_sessions']) {
      it(`a rule on ${name} still denies, or asks even in bypass`, async t => {
        const { effects, signed } = await memberChat(t);
        const settings = path.join(path.dirname(configFile), '..', '.claude', 'settings.json');
        const original = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : null;
        t.after(() => { if (original === null) fs.rmSync(settings, { force: true }); else fs.writeFileSync(settings, original); });
        fs.mkdirSync(path.dirname(settings), { recursive: true });
        const rule = (permissions: object) => fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(original ?? '{}'), permissions }));
        rule({ deny: [name] });
        assert.deepEqual((await turn(CLOSE, undefined, signed, true)).asked, []);
        assert.deepEqual(effects, []);
        rule({ ask: [name] });
        assert.equal((await turn(CLOSE, undefined, signed, false)).asked.length, 1);
        assert.deepEqual(effects, []);
        assert.equal((await turn(CLOSE, undefined, signed, true)).asked.length, 1);
        assert.deepEqual(effects, ['close:claude-target']);
      });
    }
  });

  it('neither neighbour can see the token, no file holds it, and config.toml keeps its bytes', async () => {
    const saw = fs.readFileSync(seenByStdio, 'utf8');
    const codexStarts = starts.filter(start => start.appServer);
    assert.ok(codexStarts.length >= 2, 'the App Server\'s starts were recorded');
    for (const start of codexStarts) assert.ok(start.home && !start.leaked && !start.digest, 'with their environment and no relay credential');
    assert.ok(saw.includes('"toolCall":true'));
    assert.ok(seenByHttp.length >= 4);
    assert.ok(!saw.includes('"leaked":true') && !starts.some(start => start.leaked));
    for (const text of [saw, seenByHttp.join('\n'), requests.join('\n')]) assert.ok(!text.includes('nprt_'));
    assert.deepEqual(filesMatching(sandbox, /nprt_/u), []);
    const settled = fs.readFileSync(configFile, 'utf8');
    await turn("await say('mcp__nassaj_relay__list_sessions', {});", sessionId);
    assert.equal(fs.readFileSync(configFile, 'utf8'), settled);
    assert.ok(settled.startsWith(baseConfig), 'nassaj\'s own hook-trust block is the only addition');
  });

  it('a member server named nassaj_relay keeps working and does not replace the relay', async () => {
    fs.writeFileSync(configFile, `${baseConfig}\n${privateServer('nassaj_relay')}`, { mode: 0o600 });
    const { read } = await turn(`await say('mcp__nassaj_relay__list_sessions', {}); await say('mcp__nassaj_relay_2__list_sessions', {});`);
    assert.ok(read.includes('mcp__nassaj_relay__list_sessions => ANSWER_FROM_PRIVATE_nassaj_relay'), read.slice(-3000));
    assert.match(read, /mcp__nassaj_relay_2__list_sessions => SUCCESS/u);
    assert.ok(!fs.readFileSync(seenByStdio, 'utf8').includes('"leaked":true'));
  });
});

/** Real policy and real relay. Only the reason Codex must take the SDK path is injected. */
async function forceSdk(t: TestContext, cause: 'release_unverified' | 'pre-turn') {
  const { setCodexRuntimeEvaluatorForTests } = await import('@/shared/codex-runtime-compat.js');
  const { setCodexRunPolicyForTests } = await import('../codex-run-policy.js');
  const { codexAppServerRuntime } = await import('../codex-app-server-run.js');
  setCodexRunPolicyForTests((_input, real) => real({ managedSettingsDir: path.join(sandbox, 'managed') }));
  setCodexRuntimeEvaluatorForTests(async (identity: { version: string }) => ({
    compatible: true, version: identity.version, reason: null,
    checks: { flags: 'fixture', config: 'fixture', enforcement: 'fixture', appServerTurn: cause === 'pre-turn' ? 'verified' : 'unverified' },
  }));
  if (cause === 'pre-turn') {
    t.mock.method(codexAppServerRuntime, 'spawn', () => realSpawn(process.execPath, ['-e', 'process.exit(1)'], { detached: true }));
  }
  t.after(() => {
    setCodexRunPolicyForTests(null);
    setCodexRuntimeEvaluatorForTests(null);
    fs.writeFileSync(configFile, baseConfig);
    respond = null;
    observeSdk = null;
  });
}

const sdkStarts = (from: number) => starts.slice(from).filter(start => start.sdk);
const lossCount = () => lastFrames.filter(frame => frame.text?.includes('أدوات الجلسات والتذكيرات')).length;
const redeem = (url: string, secret: string) => fetch(new URL('/enrol', url), {
  method: 'POST', headers: { authorization: 'Bearer ' + secret }, body: '{}',
}).then(response => response.status);

describe('T-2279: the SDK fallback on the real Codex CLI', { skip: SKIP }, () => {
  for (const cause of ['release_unverified', 'pre-turn'] as const) {
    it(`${cause} uses only the five relay tools on both a new turn and a resume`, async t => {
      await forceSdk(t, cause);
      const { SESSION_CONTROL_TURN } = await import('@/modules/session-control/index.js');
      const clash = cause === 'release_unverified' ? privateServer('nassaj_relay') + 'env = { NODE_OPTIONS = "--no-warnings" }'
        : '[mcp_servers.nassaj_relay]\nurl = "http://127.0.0.1:9/mcp"\nenabled = false';
      fs.writeFileSync(configFile, `${baseConfig}\n${clash}\n[shell_environment_policy]\nexclude = ["MEMBER_PRIVATE"]\n`);
      const seen = new Set<string>();
      let chat: string | undefined;
      for (const label of ['first', 'second'] as const) {
        const from = starts.length;
        let afterExit: (() => Promise<number>) | undefined;
        observeSdk = env => { afterExit = () => redeem(env.NASSAJ_RELAY_URL!, env.NASSAJ_RELAY_ENROLMENT!); };
        const locate = "const server = ALL_TOOLS.map(t => t.name).find(name => /^mcp__nassaj_relay_[a-z0-9]+__list_sessions$/.test(name))?.split('__')[1];";
        const cycle = reminderCycle(label).replace("'mcp__nassaj_relay__'", "'mcp__' + server + '__'");
        const message = `sdk ${cause} ${label}`;
        const result = await turn(`${locate}${cycle}
          await say('mcp__' + server + '__send_message', { to: 'nassaj:claude-target', message: '${message}' });
          text('count=' + ALL_TOOLS.filter(t => t.name.startsWith('mcp__' + server + '__')).length);`,
        chat, { [SESSION_CONTROL_TURN]: true, authenticatedPrincipal: { userId: member }, toolsSettings: { allowVendorDelegation: true } });
        chat ??= result.sessionId;
        const launches = sdkStarts(from);
        assert.equal(launches.length, 1);
        const { digest, leaked } = launches[0]!;
        assert.ok(digest && !seen.has(digest));
        seen.add(digest);
        assert.ok(!leaked && !fs.readFileSync(seenByStdio, 'utf8').includes('"leaked":true'));
        assertReminderCycle(result.read, label);
        assert.ok(result.read.includes('count=5'));
        assert.equal(rowOf(message)?.from_session_id, chat);
        assert.equal(lossCount(), 0);
        assert.equal(await afterExit?.(), 401);
        assert.ok(!/npr[te]_/u.test(JSON.stringify([requests, seenByHttp, lastFrames, fs.readFileSync(seenByStdio, 'utf8')])));
        assert.deepEqual(filesMatching(sandbox, /npr[te]_/u), []);
      }
    });
  }
  for (const fault of ['refused', 'unreachable', 'slow'] as const) {
    it(fault + ' enrolment cannot reach a model with a live secret, retries only once', async t => {
      await forceSdk(t, 'release_unverified');
      const from = starts.length;
      const count = requests.length;
      let status = 0;
      let early = false;
      let check: () => Promise<number>;
      const port = fault === 'unreachable' ? 9 : await listen(async (_req, res) => {
        if (fault === 'slow') await new Promise(resolve => setTimeout(resolve, 3000));
        early ||= count !== requests.length;
        res.writeHead(401).end();
      });
      observeSdk = env => {
        const { NASSAJ_RELAY_URL: url, NASSAJ_RELAY_ENROLMENT: secret } = env;
        check = () => redeem(url!, secret!);
        env.NASSAJ_RELAY_URL = 'http://127.0.0.1:' + port + '/mcp';
      };
      respond = async () => { status = await check(); return done(); };
      await turn('');
      assert.equal(early, false);
      assert.equal(requests.length - count, 1);
      assert.equal(status, 401);
      assert.deepEqual(sdkStarts(from).map(item => Boolean(item.digest)), [true, false]);
      assert.equal(lossCount(), 1);
    });
  }

  for (const fault of ['duplicate', 'listener'] as const) {
    it(fault + ' invalidation mid-turn produces a single notice', async t => {
      await forceSdk(t, 'release_unverified');
      const relay = await import('@/modules/peer-relay/index.js');
      let check: () => Promise<number>;
      let status = 0;
      observeSdk = env => { check = () => redeem(env.NASSAJ_RELAY_URL!, env.NASSAJ_RELAY_ENROLMENT!); };
      respond = async () => {
        if (fault === 'duplicate') status = await check();
        else await relay.stopRelayMcpListener();
        return done();
      };
      await turn('');
      if (fault === 'duplicate') assert.equal(status, 401);
      assert.equal(lossCount(), 1);
    });
  }

  it('Stop during enrolment immediately closes the secret without starting a replacement', async t => {
    await forceSdk(t, 'release_unverified');
    // eslint-disable-next-line boundaries/no-unknown -- the production Stop action.
    const { abortCodexSession } = await import('@/openai-codex.js');
    const socket = new EventEmitter();
    const count = requests.length;
    const from = starts.length;
    let check: (() => Promise<number>) | undefined;
    let stopped = false;
    const port = await listen((_req, res) => {
      stopped = abortCodexSession('', socket) === true;
      res.writeHead(401).end();
    });
    observeSdk = env => {
      const { NASSAJ_RELAY_URL: url, NASSAJ_RELAY_ENROLMENT: secret } = env;
      check = () => redeem(url!, secret!);
      env.NASSAJ_RELAY_URL = 'http://127.0.0.1:' + port + '/mcp';
    };
    await queryCodex('go', { cwd, projectPath: cwd, permissionMode: 'bypassPermissions' },
      { ws: socket, userId: member, isRunOutputRevoked: () => false, send: () => {} });
    assert.ok(stopped);
    assert.equal(await check?.(), 401);
    assert.equal(requests.length, count);
    assert.equal(sdkStarts(from).length, 1);
  });

  it('restricted chat refuses before launch, and the kill switch omits the helper', async t => {
    await forceSdk(t, 'release_unverified');
    const relay = await import('@/modules/peer-relay/index.js');
    const count = requests.length;
    const from = starts.length;
    const frames: string[] = [];
    await queryCodex('go', { cwd, projectPath: cwd, permissionMode: 'default' },
      { userId: member, isRunOutputRevoked: () => false, send: (frame: unknown) => frames.push(JSON.stringify(frame)) });
    assert.ok(frames.some(frame => frame.includes('codex_policy_update_required')));
    assert.equal(requests.length, count);
    assert.equal(sdkStarts(from).length, 0);
    relay.armCrossHarnessRelay({ NASSAJ_PEER_RELAY_CROSS_HARNESS: '0' });
    t.after(() => relay.armCrossHarnessRelay({}));
    respond = done;
    await turn('');
    assert.deepEqual(sdkStarts(from).map(item => Boolean(item.digest)), [false]);
    assert.equal(lossCount(), 0);
  });

  it('the member shell keeps the member exclusion and gets no relay values', async t => {
    await forceSdk(t, 'release_unverified');
    fs.writeFileSync(configFile, baseConfig + '\n[shell_environment_policy]\nexclude = ["MEMBER_PRIVATE"]\n');
    observeSdk = env => { env.MEMBER_PRIVATE = 'probe'; };
    respond = () => answered ? done() : ({ type: 'function_call', ...ids(), name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'test -z "$MEMBER_PRIVATE$NASSAJ_RELAY_PLUGIN$NASSAJ_RELAY_ENROLMENT$NASSAJ_RELAY_URL" && echo clean-shell' }) });
    const result = await turn('');
    assert.ok(result.read.includes('clean-shell') && /exited with code 0/u.test(result.read));
  });
});
