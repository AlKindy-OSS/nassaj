/**
 * T-2276 — owner (Jamil, 2026-12-23): «نعم، شغّلها بحساب المرسل، طبق هذا الاصلاح», for a Codex session.
 * Real relay runtime, websocket dispatch, credential gate and queryCodex; only the Codex process is a
 * stand-in (the fake App Server) and the test writes the rollout rows the real one writes.
 */
// Must stay first: sets WORKSPACES_ROOT before @/shared/utils.js loads (B-1421).
import { TEST_GIT_PROJECT } from './modules/websocket/services/chat-websocket.test-git-project.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, it, mock } from 'node:test';

import { createFakeRun, fakeSpawn, waitUntil, type FakeRun } from './modules/providers/list/codex/__tests__/codex-app-server.fixture-helper.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sender-account-'));
const ORIGINAL = { ...process.env };
const home = path.join(sandbox, 'home');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
Object.assign(process.env, { HOME: home, DATABASE_PATH: path.join(sandbox, 'db.sqlite'), FAKE_ROLLOUTS: '1', WORKFLOW_SUPERVISOR_STATE_DIR: path.join(sandbox, 'supervisor') });
class NoSdk {
  startThread() { return this; }
  resumeThread() { return this; }
  get id() { return null; }
  async runStreamed(): Promise<never> { throw new Error('the SDK fallback must not run'); }
}
mock.module('@openai/codex-sdk', { namedExports: { Codex: NoSdk } });

const { setCodexRuntimeEvaluatorForTests } = await import('./shared/codex-runtime-compat.js');
const database = await import('./modules/database/index.js');
const relay = await import('./modules/peer-relay/index.js');
const { enqueuePeerMessage } = await import('./modules/peer-relay/peer-relay.service.js');
const { abortCodexSession, isCodexSessionActive, queryCodex } = await import('./openai-codex.js');
const codexSteer = await import('./modules/providers/list/codex/codex-steer-adapter.js');
const { codexAppServerRuntime } = await import('./modules/providers/list/codex/codex-app-server-run.js');
const { setCodexRunPolicyForTests } = await import('./modules/providers/list/codex/codex-run-policy.js');
const { userConfigDir } = await import('./services/isolation/provision-user-dirs.js');
const { admitCredentialTurn } = await import('./services/isolation/credential-gate.js');
const chat = await import('./modules/websocket/services/chat-websocket.service.js');
const { WebSocketWriter } = await import('./modules/websocket/services/websocket-writer.service.js');

const MINE = 'claude-mine';
const savedRuntime = { ...codexAppServerRuntime };
let fake: FakeRun;
let owner = 0;
let sender = 0;
let theirs = '';
let file = '';
let runtime: ReturnType<typeof relay.createPeerRelayRuntime>;

const codexDir = (id: number) => userConfigDir(id, '.codex') as string;
const loginOf = (id: number) => JSON.stringify({ OPENAI_API_KEY: `made-up-${id}` });
const rowOf = (type: string, payload: object) => `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;
const row = (id: string) => database.peerMessagesDb.get(id)!;
const starts = () => fake.trace().filter((entry) => entry.event === 'started');

/** Whether this machine's Codex can run a turn in another member's conversation. */
const sharedTransport = (appServerTurn: 'verified' | 'missing') => setCodexRuntimeEvaluatorForTests(async (identity: { version: string }) => ({
  compatible: true, version: identity.version, reason: null, checks: { flags: 'fixture', config: 'fixture', enforcement: 'fixture', appServerTurn },
}));

const chatDependencies = {
  authorizeProviderExecution: () => ({ kind: 'authorized', execution: { decisionId: 'd', launchIdentity: fake.identity, launchIdentityError: null,
    consume: () => {}, markStarted: () => {}, settle: () => {}, notStarted: () => {} } }),
  queryCodex, admitCredentialTurn, getSessionProvider: () => 'codex', getActiveClaudeSDKSessions: () => [],
};

/** A chat `userId` starts himself, as his browser sends it; returns its id. */
async function startChat(userId: number): Promise<string> {
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript([]);
  const frames: Array<Record<string, any>> = [];
  const writer = new WebSocketWriter({ readyState: 1, send: (frame: string) => { frames.push(JSON.parse(frame)); } } as never, userId);
  await chat.dispatchProviderCommand('codex-command', { type: 'codex-command', command: 'first',
    options: { cwd: TEST_GIT_PROJECT, projectPath: TEST_GIT_PROJECT, clientMsgId: 'first' } } as never, writer as never, chatDependencies as never,
  userId, Object.freeze({ id: userId, role: 'user', authenticationKind: 'session', authorizationGeneration: 1 }) as never);
  const id = frames.find((frame) => frame.kind === 'session_created')?.newSessionId as string | undefined;
  assert.ok(id, JSON.stringify(frames));
  return id;
}

before(async () => {
  fake = await createFakeRun('codex-sender-fake');
  setCodexRunPolicyForTests(async () => null);
  process.env.FAKE_CODEX_DIR = fake.dir;
  Object.assign(codexAppServerRuntime, { exitGraceMs: 3000, termGraceMs: 300, interruptGraceMs: 300, spawn: fakeSpawn });
  await database.initializeDatabase();
  [owner, sender] = ['theirs', 'mine'].map((name) => Number(database.userDb.createUser(name, 'hash', 'user').id)) as [number, number];
  const project = database.projectsDb.createProjectPath(TEST_GIT_PROJECT, 'Shared', owner).project!;
  for (const id of [owner, sender]) {
    fs.mkdirSync(codexDir(id), { recursive: true });
    fs.writeFileSync(path.join(codexDir(id), 'auth.json'), loginOf(id), { mode: 0o600 });
    database.projectMembersDb.addAndRotateProjectAccess(project.project_id, id, 'member', owner);
  }
  sharedTransport('verified');
  theirs = await startChat(owner);
  file = path.join(codexDir(owner), 'sessions/2026/12/23', `rollout-2026-12-23T12-00-00-${theirs}.jsonl`);
  database.sessionsDb.createSession(theirs, 'codex', TEST_GIT_PROJECT, 'Codex work', undefined, undefined, file);
  database.sessionsDb.createSession(MINE, 'claude', TEST_GIT_PROJECT, 'Claude work', undefined, undefined, path.join(sandbox, 'mine.jsonl'));
  database.participantsDb.recordSpawn(MINE, sender, { provider: 'claude', projectPath: TEST_GIT_PROJECT });
  runtime = relay.createPeerRelayRuntime({
    env: process.env, isSessionRunLive: () => true, resolveClaudeBinary: () => process.execPath, ledgerCostUsd: async () => null,
    canReadSession: chat.isSessionVisibleToUser, isProjectMember: chat.isSharedSessionWriter,
    sessionRunning: () => null, notifySession: () => undefined, activeMemberCount: () => 2,
    getUser: (id: number) => database.userDb.getUserById(id) as never,
    createWriter: (userId: number, sessionId: string) => {
      const writer = new WebSocketWriter({ readyState: 1, send() {} } as never, userId);
      writer.setSessionId(sessionId);
      return writer;
    },
    dispatchProviderCommand: (type: string, data: unknown, writer: unknown, userId: number, principal: unknown) =>
      chat.dispatchProviderCommand(type, data as never, writer as never, chatDependencies as never, userId, principal as never),
    acquireWriterLease: async () => ({ release: () => undefined }), runOutsideWriterContext: (fn: () => Promise<any>) => fn(),
    isUnsupportedPath: () => false, abortSession: () => undefined,
    codex: { isLive: isCodexSessionActive, abort: abortCodexSession, steer: codexSteer.findCodexPeerSteerTarget,
      resolveBinary: () => process.execPath, isUnsupportedPath: () => false },
  } as never);
});

afterEach(() => { fs.rmSync(path.join(fake.dir, 'release'), { force: true }); });

after(() => {
  runtime.stop();
  database.closeConnection();
  Object.assign(codexAppServerRuntime, savedRuntime);
  setCodexRuntimeEvaluatorForTests(null);
  setCodexRunPolicyForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fake.cleanup();
  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(TEST_GIT_PROJECT, { recursive: true, force: true });
});

function send(message: string): string {
  const run = relay.createPeerRunState({ activeMemberCount: 2, userId: sender, sessionId: MINE, permissionMode: 'bypassPermissions' });
  const sent = enqueuePeerMessage({ run, senderSessionId: MINE, senderAgentId: null, targetSessionId: theirs, message, summary: null, hop: 1, notifyWhenIdle: false });
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}

it('رسالة من جلستي إلى جلسة كودكس لعضو آخر تعمل بحسابي، في المحادثة نفسها', async () => {
  sharedTransport('verified');
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript([{ hold: true }]);
  const id = send('please look');
  const pass = runtime.tick();
  await waitUntil(() => fake.trace().some((entry) => entry.event === 'held'), 'the Codex turn', 20_000);
  const { codexHome, home: runHome } = starts().at(-1)!.env as { codexHome: string; home: string };
  assert.equal(runHome, userConfigDir(sender, ''), 'my HOME');
  assert.equal(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8'), loginOf(sender), 'my login');
  const started = fake.trace().findLast((entry) => entry.method === 'turn/start')?.params as Record<string, any>;
  fs.appendFileSync(file, rowOf('event_msg', { type: 'task_started', turn_id: 't' })
    + rowOf('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: started.input[0].text }] })
    + rowOf('event_msg', { type: 'task_complete', turn_id: 't', last_agent_message: 'done' }));
  fake.release();
  await pass;
  assert.deepEqual([row(id).state, row(id).cause], ['delivered', null]);
  assert.equal(database.sessionsDb.getSessionById(theirs)!.jsonl_path, file);
  assert.equal(database.participantsDb.resolveStrictSpawnOwnerUserId(theirs), owner, 'still his session');
});

it('a Codex that cannot run another member\'s conversation: failed for good, one notice to me, no turn on any account', async () => {
  sharedTransport('missing');
  const before = starts().length;
  const id = send('please look again');
  await runtime.tick();
  await runtime.tick();
  assert.deepEqual([row(id).state, row(id).cause], ['failed', 'shared_writing_unsupported']);
  assert.equal(starts().length, before);
  const notices = database.getConnection().prepare("SELECT to_session_id, run_user_id FROM peer_messages WHERE id LIKE 'pm_notice_%'").all();
  assert.deepEqual(notices, [{ to_session_id: MINE, run_user_id: sender }]);
});

it('B-2259: أرسل تقريرين إلى جلسة كودكس وهي تعمل، فتستلمهما قبل انتهاء الدور نفسه', async () => {
  sharedTransport('verified');
  const source = 'claude-owner';
  database.sessionsDb.createSession(source, 'claude', TEST_GIT_PROJECT, 'Owner review');
  database.participantsDb.recordSpawn(source, owner, { provider: 'claude', projectPath: TEST_GIT_PROJECT });
  const run = relay.createPeerRunState({ activeMemberCount: 2, userId: owner, sessionId: source, permissionMode: 'default' });
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript([
    { notify: { method: 'mcpServer/startupStatus/updated', params: { threadId: '{{threadId}}', name: 'nassaj_relay', status: 'ready' } } },
    { hold: true }, { relayCall: { tool: 'list_reminders', arguments: {} } },
  ]);
  process.env.FAKE_STEER_IMMEDIATE = '1';
  const frames: Array<Record<string, any>> = [];
  const seen = fake.trace().length;
  const events = (name: string) => fake.trace().slice(seen).filter(entry => entry.event === name);
  const done = queryCodex('continue', { sessionId: theirs, cwd: TEST_GIT_PROJECT, projectPath: TEST_GIT_PROJECT }, {
    userId: owner, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send: (frame: unknown) => frames.push(typeof frame === 'string' ? JSON.parse(frame) : structuredClone(frame)),
  });
  try {
    await waitUntil(() => events('held').length === 1, 'Codex is working');
    for (const message of ['first report', 'second report']) {
      const sent = enqueuePeerMessage({ run, senderSessionId: source, senderAgentId: null, targetSessionId: theirs,
        message, summary: null, hop: 1, notifyWhenIdle: false });
      assert.equal(sent.status, 'queued', sent.text);
      await runtime.tick();
      await waitUntil(() => row(sent.id!).state === 'delivered', 'report delivered in the live Codex turn');
      assert.equal(row(sent.id!).delivery_path, 'steer');
      assert.equal(isCodexSessionActive(theirs), true);
    }
    assert.equal(events('steer').length, 2);
    assert.ok(events('steer').every(event => event.sameTurn && event.threadId === theirs));
    assert.equal(events('started').length, 1);
  } finally {
    fake.release();
    await done;
    delete process.env.FAKE_STEER_IMMEDIATE;
  }
  assert.match(events('relay-call').at(-1)!.text, /cannot use reminders/u, 'the same MCP grant saw the incoming hop');
  assert.equal(frames.some(frame => ['steer-queued', 'steer-delivered'].includes(frame.type)), false);
  assert.equal(codexSteer.findCodexPeerSteerTarget(theirs), null);
});
