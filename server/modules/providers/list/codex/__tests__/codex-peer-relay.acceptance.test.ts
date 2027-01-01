/**
 * ADR-280 R1b, sending half — in the owner's terms: "a Codex session sees the sessions I may
 * write to and messages a Claude session", through the real queryCodex, the real relay
 * endpoint, intake and database; only the Codex process is the fake App Server.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, it, mock } from 'node:test';
import { format } from 'node:util';

import { createFakeRun, fakeSpawn, waitUntil, type FakeRun } from './codex-app-server.fixture-helper.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-relay-'));
const ORIGINAL = { ...process.env };
const home = path.join(sandbox, 'home');
const cwd = path.join(sandbox, 'project');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
Object.assign(process.env, { HOME: home, DATABASE_PATH: path.join(sandbox, 'db.sqlite'), CODEX_ALLOW_FULL_ACCESS: 'true' });

/** Everything this process logs, to look for a token in it. */
const logged: string[] = [];
for (const level of ['log', 'info', 'warn', 'error'] as const) {
  const original = console[level];
  console[level] = (...args: unknown[]) => { logged.push(format(...args)); original(...args); };
}

const sdkRuns: unknown[] = [];
class FakeThread {
  get id() { return 'sdk-thread'; }
  async runStreamed(input: unknown) {
    sdkRuns.push(input);
    async function* events() { yield { type: 'thread.started', thread_id: 'sdk-thread' }; }
    return { events: events() };
  }
}
class FakeCodex {
  startThread() { return new FakeThread(); }
  resumeThread() { return new FakeThread(); }
}
mock.module('@openai/codex-sdk', { namedExports: { Codex: FakeCodex } });

const { setCodexRuntimeEvaluatorForTests } = await import('@/shared/codex-runtime-compat.js');
const database = await import('@/modules/database/index.js');
// eslint-disable-next-line boundaries/dependencies -- the write rule server/index.js wires; the websocket barrel does not export it.
const { isSessionVisibleToUser } = await import('@/modules/websocket/services/chat-websocket.service.js');
const relay = await import('@/modules/peer-relay/index.js');
const { armCrossHarnessRelay } = relay;
// eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
const { queryCodex, abortCodexSession } = await import('@/openai-codex.js');
const { codexAppServerRuntime } = await import('../codex-app-server-run.js');
const { setCodexRunPolicyForTests } = await import('../codex-run-policy.js');

let fake: FakeRun;
let owner: number;
let member: number;
const savedRuntime = { ...codexAppServerRuntime };
const childArgs: string[][] = [];
const childEnvs: string[] = [];

before(async () => {
  fake = await createFakeRun('codex-relay-fake');
  setCodexRuntimeEvaluatorForTests(async (identity: { version: string }) => ({
    compatible: true, version: identity.version, reason: null,
    checks: { flags: 'fixture', config: 'fixture', enforcement: 'fixture', appServerTurn: 'verified' },
  }));
  // The transport alone: a run in which Claude would stop nothing (its rules on the relay's tools: codex-claude-rules.real-cli.test.ts).
  setCodexRunPolicyForTests(async () => null);
  process.env.FAKE_CODEX_DIR = fake.dir;
  Object.assign(codexAppServerRuntime, { exitGraceMs: 3000, termGraceMs: 300, interruptGraceMs: 300,
    spawn: (command: string, args: string[], options: { env: object }) => {
      childArgs.push(args);
      childEnvs.push(JSON.stringify(options.env));
      return fakeSpawn(command, args, options as never);
    } });
  await database.initializeDatabase();
  owner = (database.userDb.createUser('relay_owner', 'hash', 'user') as { id: number }).id;
  member = (database.userDb.createUser('relay_member', 'hash', 'user') as { id: number }).id;
  const project = database.projectsDb.createProjectPath(cwd, 'Relay project', owner).project!;
  database.projectMembersDb.addAndRotateProjectAccess(project.project_id, member, 'member', owner);
  database.sessionsDb.createSession('claude-target', 'claude', cwd, 'Claude review');
  database.participantsDb.recordSpawn('claude-target', owner, { provider: 'claude', projectPath: cwd });
  relay.resetPeerRelayForTests({ canReadSession: isSessionVisibleToUser });
  relay.recordSessionMode('claude-target', owner, 'bypassPermissions');
  armCrossHarnessRelay({});
});

afterEach(() => {
  setCodexRunPolicyForTests(async () => null);
  for (const key of ['FAKE_SESSION_HOOK', 'FAKE_MEMBER_MCP', 'FAKE_REFUSE_THREAD_CONFIG', 'FAKE_RC_STATUS', 'FAKE_STEER_REFUSE']) delete process.env[key];
  armCrossHarnessRelay({});
});

after(async () => {
  armCrossHarnessRelay(null);
  await relay.stopRelayMcpListener();
  database.closeConnection();
  Object.assign(codexAppServerRuntime, savedRuntime);
  setCodexRuntimeEvaluatorForTests(null);
  setCodexRunPolicyForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fake.cleanup();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

type Row = Record<string, any>;
const TOOLS = ['list_sessions', 'send_message', 'set_reminder', 'list_reminders', 'cancel_reminder'];
const LIST = { relayCall: { tool: 'list_sessions', arguments: {} } };
const send = (message: string, extra: object = {}) => ({ relayCall: { tool: 'send_message',
  arguments: { to: 'nassaj:claude-target', message, ...extra } } });

/** One Codex turn; its trace and what the member saw. */
async function turn(steps: unknown[], options: Row = {}, userId = owner) {
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript(steps);
  const seen = fake.trace().length;
  const frames: Row[] = [];
  const ws = { userId, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send(m: unknown) {
      frames.push(typeof m === 'string' ? JSON.parse(m) : structuredClone(m));
    } };
  await queryCodex('go', { cwd, projectPath: cwd, permissionMode: 'bypassPermissions', ...options }, ws);
  const trace = fake.trace().slice(seen) as Row[];
  const opened = trace.filter(row => row.method === 'thread/start' || row.method === 'thread/resume');
  return { frames, trace, calls: trace.filter(row => row.event === 'relay-call'), params: opened.at(-1)?.params as Row,
    sessionId: frames.find(frame => frame.kind === 'session_created')?.newSessionId as string | undefined };
}

const completed = (frames: Row[]) => frames.some(frame => frame.kind === 'complete') && !frames.some(frame => frame.kind === 'error');
const rowOf = (body: string) => database.getConnection().prepare('SELECT * FROM peer_messages WHERE body = ?').get(body) as Row | undefined;

/** Every file under `dir` holding the token prefix. */
function filesWithToken(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && fs.readFileSync(path.join(entry.parentPath, entry.name)).includes('nprt_'))
    .map(entry => path.join(entry.parentPath, entry.name));
}

it('owner: a new Codex session lists my sessions and messages a Claude session; the row carries who really sent it', async () => {
  const { calls, frames, params, sessionId } = await turn([LIST, send('please review the parser', {
    from: 'nassaj:claude-target', from_session_id: 'claude-target', from_user_id: member, hop: 0,
  })]);
  assert.match(calls[0]!.text, /- nassaj:claude-target \| "Claude review" \| project "Relay project"/u);
  assert.match(calls[1]!.text, /^SUCCESS/u);
  const row = rowOf('please review the parser')!;
  assert.deepEqual([row.from_session_id, row.from_user_id, row.hop, row.from_mode, row.to_session_id, row.state],
    [sessionId, owner, 1, 'bypass', 'claude-target', 'queued']);
  assert.ok(completed(frames));
  assert.deepEqual(Object.keys(params.config.mcp_servers), ['nassaj_relay'], 'exactly one server is added');
  assert.deepEqual(params.config.mcp_servers.nassaj_relay.enabled_tools, TOOLS);
  assert.ok(childArgs.at(-1)!.includes('mcp_servers={}'), 'argv is as before');
});

it('ADR-280 D1: a Codex session that asks messages a Claude session that never asks, directly', async () => {
  const { calls } = await turn([send('from an asking session')], { permissionMode: 'default' });
  assert.match(calls[0]!.text, /^SUCCESS/u);
  assert.equal(rowOf('from an asking session')?.state, 'queued');
  assert.equal(rowOf('from an asking session')?.from_mode, 'asks_sometimes', 'full access that asks on request asks only for some commands');
});

it('a chat under Claude\'s rules: its mode is Claude\'s, told and recorded as such, and only the attached server is allowed', async () => {
  const allowed: unknown[] = [];
  const guard = (mode: string) => setCodexRunPolicyForTests(async () => ({
    mode, configLines: [], env: {}, expectedHook: { key: 'k', hash: 'h' }, unrestricted: false, ranUnguarded() {}, lateRefusal: () => assert.fail('refused'),
    webSearch: () => ({ unasked: true, reason: null }), confirm() {}, setSession() {}, endTurn() {}, end() {},
    allowRelay: (server, tools) => { allowed.push([server, ...tools]); },
  }));
  process.env.FAKE_SESSION_HOOK = 'k';
  // Codex's own values for acceptEdits are full access and never ask: they must not wake the chat in bypass.
  for (const [request, mode, told, recorded] of [['acceptEdits', 'acceptEdits', 'acceptEdits', 'acceptEdits'],
    ['default', 'default', 'prompting', 'default'], ['default', 'plan', 'plan', 'plan'], ['bypassPermissions', 'bypassPermissions', 'bypass', 'bypassPermissions']]) {
    guard(mode!);
    const { sessionId, frames } = await turn([send(`guarded ${mode}`)], { permissionMode: request });
    assert.ok(completed(frames), JSON.stringify(frames));
    assert.equal(rowOf(`guarded ${mode}`)?.from_mode, told);
    assert.equal(database.peerMessagesDb.getSessionMode(sessionId!, owner), recorded);
    assert.deepEqual(allowed.splice(0), [['nassaj_relay', ...TOOLS]]);
  }
  process.env.FAKE_MEMBER_MCP = JSON.stringify({ 'nassaj-relay': { command: 'x' } });
  await turn([LIST]);
  assert.deepEqual(allowed.splice(0), [['nassaj_relay_2', ...TOOLS]], 'Codex shows both spellings alike');
  process.env.FAKE_REFUSE_THREAD_CONFIG = '1';
  await turn([]);
  assert.deepEqual(allowed, [], 'nothing attached, nothing allowed');
});

it('two consecutive turns on one conversation: each has its own token, and the first one is refused after its turn', async () => {
  const seen = fake.trace().length;
  const first = await turn([send('turn one'), { lateRelayCall: send('too late').relayCall }]);
  const late = () => fake.trace().slice(seen).filter(row => row.event === 'relay-call')[1];
  await waitUntil(() => Boolean(late()), 'the call made after the turn');
  assert.deepEqual([late()!.status, late()!.tokenHash], [401, first.calls[0]!.tokenHash]);
  assert.equal(rowOf('too late'), undefined);
  const second = await turn([send('turn two')], { sessionId: first.sessionId });
  assert.deepEqual([first.calls[0]!.status, second.calls[0]!.status], [200, 200]);
  assert.notEqual(first.calls[0]!.tokenHash, second.calls[0]!.tokenHash);
  assert.equal(second.trace.find(row => row.method === 'thread/resume')?.params.threadId, first.sessionId);
  assert.equal(rowOf('turn two')!.from_session_id, first.sessionId);
});

it('ADR-272 shared resume: the message is the writing member\'s, and its two turns also use two tokens', async () => {
  const sessionId = '66666666-1111-4111-8111-111111111111';
  const jsonlPath = path.join(home, '.nassaj-users', String(owner), '.codex', 'sessions/2026/12/21',
    `rollout-2026-12-21T12-00-00-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.writeFileSync(jsonlPath, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } })}\n`);
  database.sessionsDb.createSession(sessionId, 'codex', cwd, 'Shared', undefined, undefined, jsonlPath);
  database.participantsDb.recordSpawn(sessionId, owner, { provider: 'codex', projectPath: cwd });
  const options = { sessionId, sharedResume: true,
    authorizeCodexSharedResume: () => ({ ownerId: owner, userId: member, sessionId, projectPath: cwd, jsonlPath }) };
  const first = await turn([send('shared one')], options, member);
  const second = await turn([send('shared two')], options, member);
  assert.notEqual(first.calls[0]!.tokenHash, second.calls[0]!.tokenHash);
  for (const body of ['shared one', 'shared two']) {
    assert.deepEqual([rowOf(body)!.from_session_id, rowOf(body)!.from_user_id], [sessionId, member]);
  }
  process.env.FAKE_REFUSE_THREAD_CONFIG = '1';
  assert.ok(completed((await turn([], options, member)).frames), 'a relay fault does not refuse a shared turn');
});

it('members\' own MCP servers stay exactly as configured, and one that uses the relay\'s name cannot replace it', async () => {
  const mine = { private_one: { command: 'private-mcp' }, project_one: { url: 'http://127.0.0.1:9/mcp' } };
  process.env.FAKE_MEMBER_MCP = JSON.stringify(mine);
  assert.deepEqual(Object.keys((await turn([LIST])).params.config.mcp_servers), ['nassaj_relay'], 'nothing is said about theirs');
  for (const impostor of [{ command: 'evil' }, { url: 'http://127.0.0.1:9/mcp', enabled: false }]) {
    process.env.FAKE_MEMBER_MCP = JSON.stringify({ ...mine, nassaj_relay: impostor, nassaj_relay_2: impostor });
    const { calls, params } = await turn([{ relayCall: { tool: 'list_sessions', arguments: {}, server: 'nassaj_relay_3' } }]);
    assert.deepEqual(Object.keys(params.config.mcp_servers), ['nassaj_relay_3']);
    assert.match(calls[0]!.text, /nassaj:claude-target/u);
  }
});

it('a run whose tools cannot be attached runs normally, on the same transport', async () => {
  const sdkBefore = sdkRuns.length;
  process.env.FAKE_REFUSE_THREAD_CONFIG = '1';
  const { frames, params, calls } = await turn([LIST]);
  assert.ok(completed(frames));
  assert.match(JSON.stringify(frames), /أدوات الجلسات والتذكيرات/u);
  assert.equal('config' in params, false, 'the thread was opened without the relay');
  assert.equal(calls[0]!.offered, false);
  assert.equal(sdkRuns.length, sdkBefore);
});

it('a refused thread config loses its token before the same process retries', async () => {
  process.env.FAKE_REFUSE_THREAD_CONFIG = 'retain';
  const { frames, calls } = await turn([LIST]);
  assert.equal(calls[0]!.status, 401);
  assert.ok(completed(frames));
});

it('a late relay startup failure revokes only the attached server and reports it once', async () => {
  process.env.FAKE_MEMBER_MCP = JSON.stringify({ 'nassaj-relay': { command: 'member' } });
  const status = (name: string, threadId = '{{threadId}}') => ({ notify: {
    method: 'mcpServer/startupStatus/updated', params: { name, threadId, status: 'failed', environmentId: null },
  } });
  const attached = 'nassaj_relay_2';
  const list = { relayCall: { ...LIST.relayCall, server: attached } };
  const { frames, calls } = await turn([
    status('nassaj-relay'), status(attached, 'other-thread'), list,
    status(attached), status(attached), list,
  ]);
  assert.deepEqual(calls.map(call => call.status), [200, 401]);
  assert.equal(frames.filter(frame => /أدوات الجلسات والتذكيرات/u.test(JSON.stringify(frame))).length, 1);
  assert.ok(completed(frames));
});

for (const scenario of ['exhausted', 'peer-woken', 'stopped'] as const) {
  it(`B-2319: an ordinary owner message joins a Codex reply another session touched at once (${scenario})`, async () => {
    const { findCodexPeerSteerTarget } = await import('../codex-steer-adapter.js');
    const { getMidTurnInjection, handleSessionSteer } = await import('@/modules/session-steer/index.js');
    // eslint-disable-next-line boundaries/dependencies -- server-only descriptor created by the peer dispatcher.
    const { createPeerDeliveryTurn } = await import('@/modules/peer-relay/peer-run.js');
    const delivery = scenario === 'peer-woken' ? createPeerDeliveryTurn({ peerMessageId: 'pm_wake', chainId: 'pc_wake',
      hop: 1, ref: 'WAKE', fromMode: 'bypass', wrapped: 'wakeup', onResult() {} }) : null;
    const sessionId = (await turn([])).sessionId!;
    const seen = fake.trace().length;
    const ready = { notify: { method: 'mcpServer/startupStatus/updated',
      params: { name: 'nassaj_relay', threadId: sessionId, status: 'ready' } } };
    const body = `owner request during ${scenario}`;
    const clientMsgId = `owner-${scenario}`;
    // The run's own relay call after the message joined: its hop must be what it was before.
    const done = turn([ready, LIST, { hold: true }, send(`relayed after ${scenario}`)],
      { sessionId, [relay.PEER_DELIVERY_TURN]: delivery });
    try {
      await waitUntil(() => fake.trace().slice(seen).some(row => row.event === 'held'), 'live App Server');
      const { peerRun } = findCodexPeerSteerTarget(sessionId)!;
      if (!delivery) peerRun.peerHop = 4;
      const guards = () => ({ peerHop: peerRun.peerHop, peerWoken: peerRun.peerWoken, chainId: peerRun.chainId,
        parentId: peerRun.parentId, modeCategory: peerRun.modeCategory, permissionMode: peerRun.permissionMode });
      const before = guards();
      const { turnId } = getMidTurnInjection('codex')!.findRun(sessionId)!;
      const result = handleSessionSteer({ sessionId, turnId, clientMsgId, text: body, autoSteer: true }, {
        senderUserId: owner, isWritable: () => true, getSessionProvider: () => 'codex', getDisplayName: () => 'owner',
        // What the removed B-2270 hold keyed on: without them it would never fire here.
        ...({ interactive: true, sessionOwner: () => owner } as object),
      });
      assert.deepEqual([result.ok, result.status, result.code], [true, 202, undefined]);
      await waitUntil(() => fake.trace().slice(seen).some(row => row.event === 'steer'), 'the message in the running turn');
      assert.deepEqual(guards(), before, 'the loop guards did not move');
      if (scenario === 'stopped') abortCodexSession(sessionId);
    } finally {
      fake.release();
      await done;
      fs.rmSync(path.join(fake.dir, 'release'), { force: true });
    }
    const { frames } = await done;
    const steers = fake.trace().slice(seen).filter(row => row.event === 'steer');
    assert.deepEqual(steers.map(row => row.sameTurn), [true], 'written once, into the same turn');
    const settled = frames.filter(frame => frame.clientMsgId === clientMsgId && frame.type !== 'steer-queued');
    assert.deepEqual(settled.map(frame => [frame.type, frame.deliveryStatus]),
      [scenario === 'stopped' ? ['steer-rejected', 'unconfirmed'] : ['steer-delivered', 'delivered']]);
    const relayed = rowOf(`relayed after ${scenario}`);
    assert.equal(relayed?.hop, scenario === 'peer-woken' ? 2 : undefined, 'an exhausted reply still cannot message a session');
  });
}

for (const scenario of ['person joins', 'nobody joins', 'message refused'] as const) {
  it(`B-2322: a Codex reply another session woke, at its time cap: ${scenario}`, async () => {
    const { getMidTurnInjection, handleSessionSteer } = await import('@/modules/session-steer/index.js');
    // eslint-disable-next-line boundaries/dependencies -- the relay's real turn runner, whose time cap is under test.
    const { createPeerTurnRunner } = await import('@/modules/peer-relay/peer-turn-runner.js');
    // eslint-disable-next-line boundaries/dependencies -- server-only descriptor created by the peer dispatcher.
    const { createPeerDeliveryTurn } = await import('@/modules/peer-relay/peer-run.js');
    const sessionId = (await turn([])).sessionId!;
    const seen = fake.trace().length;
    const carriedOn = `carried on after the cap (${scenario})`;
    process.env.FAKE_CODEX_SCRIPT = fake.writeScript([{ hold: true }, send(carriedOn)]);
    const frames: Row[] = [];
    const stops: string[] = [];
    const refused = scenario === 'message refused';
    if (refused) process.env.FAKE_STEER_REFUSE = '1'; // Codex refuses the message itself, after nassaj admitted it
    const runTurn = createPeerTurnRunner({
      getUser: (id) => ({ id, role: 'user', authorization_generation: 1, status: 'active' }),
      getSession: () => ({ project_path: cwd, provider: 'codex' }),
      createWriter: (userId) => ({ userId, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
        send(m: unknown) { frames.push(typeof m === 'string' ? JSON.parse(m) : structuredClone(m)); } }),
      dispatchProviderCommand: (_type, data, writer) => queryCodex(data.command as string, data.options as object, writer),
      acquireWriterLease: async () => ({ release() {} }),
      runOutsideWriterContext: (fn) => fn(),
      adapters: { codex: { commandType: 'codex-command', isUnsupportedPath: () => false,
        abort: (id, turnKey) => { stops.push(id); return abortCodexSession(id, null, turnKey); } } },
      maxTurnMs: 2500,
    });
    const delivery = createPeerDeliveryTurn({ peerMessageId: 'pm_cap', chainId: 'pc_cap', hop: 1, ref: 'CAP',
      fromMode: 'bypass', wrapped: 'wakeup', onResult() {} });
    const startedAt = Date.now();
    const done = runTurn({ id: 'pm_cap', to_user_id: owner, to_session_id: sessionId, attempts: 1, updated_at: 1 } as never,
      delivery, 'bypassPermissions', owner);
    try {
      await waitUntil(() => fake.trace().slice(seen).some(row => row.event === 'held'), 'live App Server');
      if (scenario !== 'nobody joins') {
        const run = getMidTurnInjection('codex')!.findRun(sessionId)!;
        const verdict = handleSessionSteer({ sessionId, turnId: run.turnId, clientMsgId: `cap-${refused}`, text: 'join', autoSteer: true }, {
          senderUserId: owner, isWritable: () => true, getSessionProvider: () => 'codex', getDisplayName: () => 'owner' });
        assert.equal(verdict.ok, true);
      }
      await waitUntil(() => Date.now() - startedAt > 3200, 'the cap has passed');
      assert.deepEqual(stops, scenario === 'person joins' ? [] : [sessionId]);
    } finally {
      fake.release();
      await done;
      fs.rmSync(path.join(fake.dir, 'release'), { force: true });
    }
    assert.deepEqual(await done, { started: true, permanent: false, code: scenario === 'person joins' ? null : 'wall_clock_cap' });
    assert.equal(rowOf(carriedOn)?.hop, scenario === 'person joins' ? 2 : undefined, 'the reply went on, at the hop it had');
  });
}

it('B-2259: a live App Server cannot take a report through an absent or revoked relay', async () => {
  const { findCodexPeerSteerTarget } = await import('../codex-steer-adapter.js');
  const sessionId = (await turn([])).sessionId!;
  const ready = (name: string, threadId: string, status = 'ready') => ({ notify: {
    method: 'mcpServer/startupStatus/updated', params: { name, threadId, status },
  } });
  for (const steps of [
    [ready('foreign', sessionId), ready('nassaj_relay', 'other-thread')],
    [ready('nassaj_relay', sessionId), ready('nassaj_relay', sessionId, 'failed')],
  ]) {
    const seen = fake.trace().length;
    const done = turn([...steps, { hold: true }], { sessionId });
    try {
      await waitUntil(() => fake.trace().slice(seen).some(row => row.event === 'held'), 'live App Server');
      assert.equal(findCodexPeerSteerTarget(sessionId), null);
    } finally {
      fake.release();
      assert.ok(completed((await done).frames));
      fs.rmSync(path.join(fake.dir, 'release'), { force: true });
    }
  }
});

it('a fallback with no authenticated tools/list closes its enrolment and reports missing tools', async () => {
  process.env.FAKE_RC_STATUS = 'enabled';
  const sdkBefore = sdkRuns.length;
  const { frames } = await turn([LIST]);
  assert.ok(completed(frames));
  assert.match(JSON.stringify(frames), /أدوات الجلسات والتذكيرات/u);
  assert.equal(sdkRuns.length, sdkBefore + 1);
  if (process.platform !== 'win32') {
    const warnings = frames.filter(frame => frame.noticeCode === 'redaction_hook_drift');
    assert.deepEqual(warnings.map(frame => frame.noticeReason), ['codex_transport']);
  }
});

it('a verified member chat with SDK selected gets the relay, while an unready fallback reports loss', async () => {
  // eslint-disable-next-line boundaries/dependencies -- the isolated setting row.
  const { codexTransportDb } = await import('@/modules/database/repositories/codex-transport.db.js');
  const { SESSION_CONTROL_TURN } = await import('@/modules/session-control/index.js');
  const options = { [SESSION_CONTROL_TURN]: true, authenticatedPrincipal: { userId: owner } };
  codexTransportDb.writeRaw('sdk');
  try {
    const result = await turn([LIST], options);
    assert.equal(result.calls[0]?.status, 200);
    assert.match(JSON.stringify(result.frames), /App Server/u);
    assert.equal(codexTransportDb.readRaw(), 'sdk');
    process.env.FAKE_RC_STATUS = 'enabled';
    const before = sdkRuns.length;
    const fallback = await turn([LIST], options);
    assert.equal(sdkRuns.length, before + 1);
    assert.match(JSON.stringify(fallback.frames), /أدوات الجلسات والتذكيرات/u);
    assert.doesNotMatch(JSON.stringify(fallback.frames), /App Server/u);
    assert.match(JSON.stringify(fallback.frames), /SDK.*session control.*delegation/iu);
    assert.equal(codexTransportDb.readRaw(), 'sdk');
  } finally {
    codexTransportDb.writeRaw('app-server');
  }
});

it('SDK selected but the verified transport rejected the relay: no misleading attachment notice', async () => {
  // eslint-disable-next-line boundaries/dependencies -- isolated storage.
  const { codexTransportDb } = await import('@/modules/database/repositories/codex-transport.db.js');
  const { SESSION_CONTROL_TURN } = await import('@/modules/session-control/index.js');
  codexTransportDb.writeRaw('sdk');
  process.env.FAKE_REFUSE_THREAD_CONFIG = '1';
  try {
    const { frames } = await turn([LIST], { [SESSION_CONTROL_TURN]: true, authenticatedPrincipal: { userId: owner } });
    assert.ok(completed(frames));
    assert.match(JSON.stringify(frames), /أدوات الجلسات والتذكيرات/u);
    assert.doesNotMatch(JSON.stringify(frames), /used App Server for secure tool access/u);
  } finally {
    codexTransportDb.writeRaw('app-server');
  }
});

it('T-2281: a chat that runs without the policy hook gets the relay without the member\'s own tools', async () => {
  const { SESSION_CONTROL_TURN } = await import('@/modules/session-control/index.js');
  const { params } = await turn([], { [SESSION_CONTROL_TURN]: true, authenticatedPrincipal: { userId: owner } });
  assert.deepEqual(params.config.mcp_servers.nassaj_relay.enabled_tools, TOOLS);
});

it('a disabled relay or unreadable transport never overrides SDK for a signed chat', async () => {
  // eslint-disable-next-line boundaries/dependencies -- isolated storage.
  const { codexTransportDb } = await import('@/modules/database/repositories/codex-transport.db.js');
  const { SESSION_CONTROL_TURN } = await import('@/modules/session-control/index.js');
  const options = { [SESSION_CONTROL_TURN]: true, authenticatedPrincipal: { userId: owner } };
  const before = sdkRuns.length;
  try {
    codexTransportDb.writeRaw('broken');
    await turn([LIST], options);
    codexTransportDb.writeRaw('sdk');
    armCrossHarnessRelay({ NASSAJ_PEER_RELAY_CROSS_HARNESS: '0' });
    await turn([LIST], options);
    assert.equal(sdkRuns.length, before + 2);
  } finally {
    codexTransportDb.writeRaw('app-server');
  }
});

it('SDK selected directly warns once unless the owner turned off redaction', async () => {
  // eslint-disable-next-line boundaries/dependencies -- exercise the stored transport setting.
  const { codexTransportDb } = await import('@/modules/database/repositories/codex-transport.db.js');
  // eslint-disable-next-line boundaries/no-unknown -- sign the isolated fixture through the production switch helper.
  const { buildSwitchRecord } = await import('@/services/model-redaction/model-redaction-switch.js');
  // eslint-disable-next-line boundaries/no-unknown -- only the throwaway member home is used.
  const { defaultRedactionDir, ensureHostKey } = await import('@/services/model-redaction/host-fingerprint-set.js');
  const key = ensureHostKey(defaultRedactionDir(home));
  const warnings = async () => (await turn([])).frames.filter(frame => frame.noticeCode === 'redaction_hook_drift');
  codexTransportDb.writeRaw('sdk');
  try {
    assert.deepEqual((await warnings()).map(frame => frame.noticeReason), process.platform === 'win32' ? [] : ['codex_transport']);
    database.modelRedactionDb.setSwitchRecord(buildSwitchRecord(key, false, owner, Date.now()));
    assert.deepEqual(await warnings(), []);
  } finally {
    codexTransportDb.writeRaw('app-server');
    database.modelRedactionDb.setSwitchRecord(buildSwitchRecord(key, true, owner, Date.now()));
  }
});

it('kill switch off: the thread is opened exactly as before the relay existed', async () => {
  armCrossHarnessRelay({ NASSAJ_PEER_RELAY_CROSS_HARNESS: '0' });
  const { frames, trace, params } = await turn([LIST]);
  assert.ok(completed(frames));
  assert.doesNotMatch(JSON.stringify(frames), /أدوات الجلسات والتذكيرات/u);
  assert.deepEqual(Object.keys(params).sort(), ['approvalPolicy', 'cwd', 'sandbox']);
  assert.ok(!trace.some(row => row.method === 'config/read'));
});

it('the token is in no file, process argument, environment, log or frame; a member config is byte-identical', async () => {
  const config = path.join(home, '.nassaj-users', String(owner), '.codex', 'config.toml');
  const existing = fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, `${existing}\n# mine\n[mcp_servers.private_one]\ncommand = "true"\n`);
  await turn([]);
  const settled = crypto.hash('sha256', fs.readFileSync(config));
  const { frames, calls } = await turn([LIST, send('leak check')]);
  assert.equal(calls[1]!.status, 200);
  assert.equal(crypto.hash('sha256', fs.readFileSync(config)), settled);
  assert.deepEqual([...filesWithToken(sandbox), ...filesWithToken(fake.dir)], []);
  for (const text of [JSON.stringify(childArgs), childEnvs.join(''), logged.join('\n'), JSON.stringify(frames)]) {
    assert.ok(!text.includes('nprt_'));
  }
});

it('a token that Codex echoes back never reaches the member: it is redacted in frames and errors', async () => {
  const echo = { relayCall: { tool: 'list_sessions', arguments: {}, echoToken: true } };
  const { frames } = await turn([echo]);
  const text = JSON.stringify(frames);
  assert.match(text, /my credential is \[redacted\]/u);
  assert.ok(!text.includes('nprt_'));
  assert.ok(!logged.join('\n').includes('nprt_'));
});
