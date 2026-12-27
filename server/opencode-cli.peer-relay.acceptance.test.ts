/**
 * ADR-280 R3, sending side — spawnOpenCode with a fake `opencode` that loads the REAL parity
 * plugin over the real fd 3, applies its `config` hook, and calls the relay the way OpenCode
 * does (before hook, MCP call, after hook). The real binary admission check is in
 * modules/providers/list/opencode/opencode-peer-relay.real-binary.test.ts (opt-in).
 */
// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, it, mock } from 'node:test';
import { format } from 'node:util';

import { installManagedClaudePlugins } from '@/shared/__tests__/fake-opencode-parity.js';

type Row = Record<string, any>;
const scratch = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'oc-relay-'));
const cwd = path.join(scratch, 'project');
const planFile = path.join(scratch, 'plan.json');
const reportFile = path.join(scratch, 'report.json');
const TOKEN = /nprt_[A-Za-z0-9_-]{43}/u;
const logged: string[] = [];
for (const level of ['log', 'info', 'warn', 'error'] as const) {
  const original = console[level];
  console[level] = (...args: unknown[]) => { logged.push(format(...args)); original(...args); };
}
const ORIGINAL = { ...process.env };

/** Reports to `reportFile` (the only place the token is written, for the test's own later call). */
const FAKE = `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('opencode v2.6.4'); process.exit(0); }
(async () => {
  const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planFile)}, 'utf8'));
  const report = { argv: process.argv.slice(2), env: JSON.stringify(process.env), results: [], mcp: null };
  const save = () => fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(report));
  const [plugin] = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).plugin;
  const hooks = await (await import(plugin)).NassajClaudeParity({});
  const config = { mcp: structuredClone(plan.mcp ?? {}) };
  await hooks.config?.(config);
  report.mcp = config.mcp;
  save();
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const at = process.argv.indexOf('--session');
  const sessionID = at > 0 ? process.argv[at + 1] : 'ses_' + process.pid;
  const say = event => console.log(JSON.stringify({ sessionID, ...event }));
  let n = 0;
  for (const { tool, args } of plan.calls) {
    const input = { sessionID, callID: 'call_' + (++n), tool };
    const output = { args };
    try {
      await hooks['tool.execute.before'](input, output);
      const name = Object.keys(config.mcp).find(key => tool.startsWith(key + '_') && config.mcp[key].url);
      const res = await fetch(config.mcp[name].url, { method: 'POST',
        headers: { ...config.mcp[name].headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: tool.slice(name.length + 1), arguments: args } }) });
      const result = { content: (await res.json()).result.content };
      await hooks['tool.execute.after']({ ...input, args }, result);
      report.results.push(result.content[0].text);
    } catch (error) { report.results.push('FAILED ' + error.message); }
    save();
  }
  if (plan.hang) { say({ type: 'step_start', part: {} }); await new Promise(() => setInterval(() => {}, 1000)); }
  if (plan.echoToken) {
    const token = config.mcp.nassaj_relay.headers.Authorization.slice(7);
    say({ type: 'text', part: { id: 'p', type: 'text', text: 'my token is ' + token } });
    process.stderr.write('oops ' + token + '\\n');
  }
  say({ type: 'text', part: { id: 'q', type: 'text', text: 'DONE' } });
  say({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop' } });
  process.exit(0);
})().catch(error => { console.error(error); process.exit(9); });
`;

let database: typeof import('@/modules/database/index.js');
let relay: typeof import('@/modules/peer-relay/index.js');
let cli: Row;
let member = 0;
let resetRelay: (seams?: Parameters<typeof relay.resetPeerRelayForTests>[0]) => void;

before(async () => {
  installManagedClaudePlugins(SANDBOX_HOME, 1);
  fs.mkdirSync(path.join(SANDBOX_HOME, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(SANDBOX_HOME, '.claude', 'AGENTS.md'), '# neutral governance\n');
  fs.mkdirSync(cwd, { recursive: true });
  const binary = path.join(scratch, 'opencode');
  fs.writeFileSync(binary, FAKE, { mode: 0o755 });
  process.env.OPENCODE_PATH = binary;
  const { fixtureAdapter } = await import('./modules/providers/list/opencode/adapter/__tests__/single-child.js');
  mock.module(new URL('./modules/providers/list/opencode/opencode-version-gate.js', import.meta.url).href, {
    namedExports: { resolveOpenCodeAdapter: async () => ({ adapter: fixtureAdapter, refusal: null, current: () => true }) },
  });
  database = await import('@/modules/database/index.js');
  await database.initializeDatabase();
  member = (database.userDb.createUser('relay_oc', 'hash', 'user') as { id: number }).id;
  assert.equal(member, 1);
  database.userDb.createUser('relay_oc_2', 'hash', 'user');
  database.projectsDb.createProjectPath(cwd, 'Relay project', member);
  database.sessionsDb.createSession('claude-target', 'claude', cwd, 'Claude review');
  database.participantsDb.recordSpawn('claude-target', member, { provider: 'claude', projectPath: cwd });
  relay = await import('@/modules/peer-relay/index.js');
  // The write rule server/index.js wires; the websocket barrel does not export it.
  const { isSessionVisibleToUser } = await import('@/modules/websocket/services/chat-websocket.service.js');
  resetRelay = (seams = {}) => relay.resetPeerRelayForTests({ canReadSession: isSessionVisibleToUser, ...seams });
  resetRelay();
  relay.armCrossHarnessRelay({});
  cli = await import('./opencode-cli.js');
});

afterEach(() => relay.armCrossHarnessRelay({}));

after(async () => {
  relay.armCrossHarnessRelay(null);
  await relay.stopRelayMcpListener();
  database.closeConnection();
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fs.rmSync(scratch, { recursive: true, force: true });
});

const report = () => JSON.parse(fs.readFileSync(reportFile, 'utf8')) as Row;
const LIST = { tool: 'nassaj_relay_list_sessions', args: {} };
const send = (message: string, extra: object = {}, server = 'nassaj_relay') => ({ tool: `${server}_send_message`,
  args: { to: 'nassaj:claude-target', message, ...extra } });
const rowOf = (body: string) => database.getConnection().prepare('SELECT * FROM peer_messages WHERE body = ?').get(body) as Row | undefined;
const tokenOf = (server = 'nassaj_relay') => TOKEN.exec(report().mcp[server].headers.Authorization)![0];

async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(ready());
}

function start(plan: Row, options: Row = {}) {
  fs.rmSync(reportFile, { force: true });
  fs.writeFileSync(planFile, JSON.stringify({ calls: [], ...plan }));
  const frames: Row[] = [];
  const ws = { userId: member, setSessionId() {}, send: (frame: Row) => { frames.push(structuredClone(frame)); } };
  const ended = (cli.spawnOpenCode('go', { cwd, projectPath: cwd, model: 'fixture/m1', permissionMode: 'default', ...options }, ws) as Promise<void>)
    .then(() => null, (error: Error) => error);
  return { frames, ended };
}

/** One finished turn. */
async function turn(plan: Row, options: Row = {}) {
  const { frames, ended } = start(plan, options);
  const error = await ended;
  return { frames, error, sessionId: frames.find((frame) => frame.kind === 'session_created')?.newSessionId as string, ...report() } as Row;
}

/** What the relay answers this token now. */
async function useToken(url: string, token: string): Promise<number> {
  return (await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
    accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status;
}

it('owner: a new OpenCode session, in a mode that asks, lists and sends with no card; the row says who really sent it', async () => {
  const result = await turn({ calls: [LIST, send('please review', { from: 'x', from_session_id: 'claude-target', from_user_id: 2, hop: 0 })] });
  assert.equal(result.error, null);
  assert.match(result.results[0], /- nassaj:claude-target \| "Claude review"/u);
  assert.match(result.results[1], /^SUCCESS/u);
  const row = rowOf('please review')!;
  assert.deepEqual([row.from_session_id, row.from_user_id, row.hop, row.state], [result.sessionId, member, 1, 'queued']);
  assert.equal(result.frames.filter((frame: Row) => frame.kind === 'permission_request').length, 0);
  assert.deepEqual(Object.keys(result.mcp), ['nassaj_relay']);
});

it('two turns of one conversation use two tokens, and an ended turn\'s token is refused', async () => {
  const one = await turn({ calls: [send('turn one')] });
  const first = tokenOf();
  await turn({ calls: [send('turn two')] }, { sessionId: one.sessionId });
  assert.notEqual(tokenOf(), first);
  assert.deepEqual([rowOf('turn one')?.from_session_id, rowOf('turn two')?.from_session_id], [one.sessionId, one.sessionId]);
  assert.deepEqual([await useToken(one.mcp.nassaj_relay.url, first), await useToken(one.mcp.nassaj_relay.url, tokenOf())], [401, 401]);
});

it('Stop ends the token at once', async () => {
  const { frames, ended } = start({ hang: true });
  await until(() => frames.some((frame) => frame.kind === 'session_created'));
  const { url } = report().mcp.nassaj_relay;
  assert.equal(await useToken(url, tokenOf()), 200);
  cli.abortOpenCodeSession(frames.find((frame) => frame.kind === 'session_created')!.newSessionId);
  assert.equal(await useToken(url, tokenOf()), 401);
  await ended;
});

it('the token is in no argument, environment, log or file but the test\'s own, and an echo of it is redacted', async () => {
  const result = await turn({ calls: [LIST], echoToken: true });
  const token = tokenOf();
  fs.rmSync(reportFile);
  for (const text of [result.argv.join(' '), result.env, JSON.stringify(result.frames), logged.join('\n')]) assert.ok(!text.includes(token));
  assert.match(JSON.stringify(result.frames), /my token is/u, 'the echo did arrive, without the token');
  for (const dir of [scratch, SANDBOX_HOME]) {
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    assert.deepEqual(files.filter((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(token)), []);
  }
});

it('the plugin never replaces a server the member already has under that name', async () => {
  const own = { nassaj_relay: { type: 'local', command: ['mine'] } };
  const result = await turn({ mcp: own });
  assert.equal(result.error, null);
  assert.deepEqual(result.mcp, own);
});

it('ADR-280 R5: on a one-member node an OpenCode session has the tools too', async (t) => {
  t.after(() => resetRelay());
  resetRelay({ activeMemberCount: () => 1 });
  const result = await turn({ calls: [LIST, send('one member')] });
  assert.match(result.results[0], /nassaj:claude-target/u);
  assert.equal(rowOf('one member')?.from_session_id, result.sessionId);
});

it('kill switch off: nothing is added, nothing listens, and the turn ends normally', async () => {
  await relay.stopRelayMcpListener();
  relay.armCrossHarnessRelay({ NASSAJ_PEER_RELAY_CROSS_HARNESS: '0' });
  const result = await turn({ calls: [LIST] });
  assert.equal(result.error, null);
  assert.deepEqual(result.mcp, {});
  assert.match(result.results[0], /^FAILED nassaj:permission_denied/u);
});

/** The descriptor the turn runner attaches; `store` is the opencode.db the conversation is in. */
async function deliver(sessionId: string, plan: Row = {}, permissionMode = 'acceptEdits', userId = member) {
  const { createPeerDeliveryTurn } = await import('@/modules/peer-relay/peer-run.js');
  const wrapped = '<nassaj-peer-message untrusted="true" from="claude-target" ref="ref_1">\nhi\n</nassaj-peer-message>';
  const delivery = createPeerDeliveryTurn({ peerMessageId: 'pm_1', chainId: 'pc_1', hop: 1, ref: 'ref_1', fromMode: 'bypass', wrapped, onResult: () => undefined });
  fs.rmSync(reportFile, { force: true });
  fs.writeFileSync(planFile, JSON.stringify({ calls: [], ...plan }));
  const frames: Row[] = [];
  const ws = { userId, setSessionId() {}, send: (frame: Row) => { frames.push(structuredClone(frame)); } };
  const error = await (cli.spawnOpenCode(wrapped, { cwd, projectPath: cwd, model: 'fixture/m1', permissionMode, sessionId,
    [relay.PEER_DELIVERY_TURN]: delivery }, ws) as Promise<void>).then(() => null, (failure: Error) => failure);
  return { delivery, frames, error, started: fs.existsSync(reportFile) };
}

/** An old conversation nassaj only inferred the owner of, in that member's store (or nowhere they can open). */
async function inferredSession(sessionId: string, inStore: boolean): Promise<void> {
  const { openCodeDbPath, addOpenCodeSession } = await import('@/modules/peer-relay/__tests__/opencode-store.test.fixture.js');
  const { default: Database } = await import('better-sqlite3');
  const store = openCodeDbPath(SANDBOX_HOME, member);
  addOpenCodeSession(store, { sessionId, owner: member, project: cwd, attribution: 'provenance' });
  const db = new Database(store);
  db.exec(`CREATE TABLE IF NOT EXISTS session_v2(id PRIMARY KEY,parent_id,directory,title,time_created,time_updated);
    CREATE TABLE IF NOT EXISTS session_message(id,session_id,time_created,time_updated,type,data);
    CREATE TABLE IF NOT EXISTS session_part(ordinal,message_id,session_id,time_created,time_updated,data);`);
  if (inStore) db.prepare('INSERT INTO session_v2 (id) VALUES (?)').run(sessionId);
  else db.prepare('DELETE FROM session WHERE id = ?').run(sessionId);
  db.close();
}
const recordOf = (sessionId: string) => ({
  owners: database.getConnection().prepare('SELECT user_id, role, attribution, message_count FROM session_participants WHERE session_id = ?').all(sessionId),
  authors: (database.getConnection().prepare('SELECT COUNT(*) AS n FROM message_authors WHERE session_id = ?').get(sessionId) as Row).n,
});

it('a delivered message runs in the old conversation and never makes its assumed owner a proven one, nor an author', async () => {
  await inferredSession('ses_guess', true);
  const before = recordOf('ses_guess');
  const { delivery, error, frames } = await deliver('ses_guess', { calls: [send('back to you')] });
  assert.equal(error, null, JSON.stringify(frames));
  assert.equal(delivery.consumed, true);
  assert.deepEqual(recordOf('ses_guess'), before);
  assert.deepEqual([rowOf('back to you')?.hop, rowOf('back to you')?.chain_id], [2, 'pc_1']);
  assert.equal(database.peerMessagesDb.getSessionMode('ses_guess', member), 'acceptEdits', 'the mode is recorded');
  await turn({}, { sessionId: 'ses_guess' });
  assert.equal((recordOf('ses_guess').owners[0] as Row).attribution, 'spawn', 'the member writing there does record them');
});

it('I1: a delivery keeps the mode the relay resolved; the member\'s own turn follows their settings', async (t) => {
  await inferredSession('ses_mode', true);
  const { claudeSpawnEnvFor } = await import('@/services/isolation/claude-spawn-env.js');
  const claude = claudeSpawnEnvFor(member, process.env)!;
  const settings = path.join(claude.CLAUDE_CONFIG_DIR ?? path.join(claude.HOME!, '.claude'), 'settings.json');
  const earlier = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : null;
  t.after(() => { if (earlier === null) fs.rmSync(settings, { force: true }); else fs.writeFileSync(settings, earlier); });
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(earlier ?? '{}'), permissions: { defaultMode: 'acceptEdits' } }));
  const recorded = () => database.peerMessagesDb.getSessionMode('ses_mode', member);
  for (const mode of ['default', 'plan']) {
    assert.equal((await deliver('ses_mode', {}, mode)).error, null);
    assert.equal(recorded(), mode);
  }
  await turn({}, { sessionId: 'ses_mode' });
  assert.equal(recorded(), 'acceptEdits');
});

it('a conversation that is not in the store the turn would open is refused before OpenCode starts', async () => {
  await inferredSession('ses_away', false);
  const { delivery, frames, started } = await deliver('ses_away');
  assert.deepEqual([delivery.consumed, started], [false, false]);
  assert.deepEqual(frames.filter((frame) => frame.code).map((frame) => [frame.kind, frame.code, frame.notStarted]), [['complete', 'peer_delivery_unavailable', true]]);
});
