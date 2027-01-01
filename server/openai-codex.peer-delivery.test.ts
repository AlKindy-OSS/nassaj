/**
 * ADR-280 R1b, receiving half — «جلسة كلود تراسل جلسة Codex قديمة فترد عليها ويصل الرد», through
 * the real relay runtime and the real queryCodex; only the Codex process is the fake App Server,
 * and the test writes the rollout rows the real one writes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, it, mock } from 'node:test';

import { createFakeRun, fakeSpawn, waitUntil, type FakeRun } from './modules/providers/list/codex/__tests__/codex-app-server.fixture-helper.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-peer-delivery-'));
const ORIGINAL = { ...process.env };
const home = path.join(sandbox, 'home');
const cwd = path.join(sandbox, 'project');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
Object.assign(process.env, { HOME: home, DATABASE_PATH: path.join(sandbox, 'db.sqlite'), CODEX_ALLOW_FULL_ACCESS: 'true',
  WORKFLOW_SUPERVISOR_STATE_DIR: path.join(sandbox, 'supervisor') });
mock.module('@openai/codex-sdk', { namedExports: { Codex: class {
  startThread() { throw new Error('the SDK fallback must not run'); }
  resumeThread() { return { id: 'sdk', runStreamed: () => { throw new Error('the SDK fallback must not run'); } }; }
} } });

const { setCodexRuntimeEvaluatorForTests } = await import('./shared/codex-runtime-compat.js');
const database = await import('./modules/database/index.js');
const relay = await import('./modules/peer-relay/index.js');
const { sessionsService } = await import('./modules/providers/services/sessions.service.js');
const { queryCodex, isCodexSessionActive, abortCodexSession } = await import('./openai-codex.js');
const { codexAppServerRuntime } = await import('./modules/providers/list/codex/codex-app-server-run.js');
const { setCodexRunPolicyForTests } = await import('./modules/providers/list/codex/codex-run-policy.js');

const OLD = '11111111-1111-4111-8111-111111111111';
const FOREIGN = '22222222-2222-4222-8222-222222222222';
const ASKER = 'claude-asker';
const savedRuntime = { ...codexAppServerRuntime };
let fake: FakeRun;
let owner: number;
let runtime: ReturnType<typeof relay.createPeerRelayRuntime>;
let frames: Array<Record<string, any>> = [];

const rowOf = (type: string, payload: object) => `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;

/** A Codex conversation started before the relay, in `codexHome`. */
function addRollout(sessionId: string, codexHome: string): string {
  const file = path.join(codexHome, 'sessions/2026/12/21', `rollout-2026-12-21T12-00-00-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rowOf('session_meta', { id: sessionId, cwd })
    + rowOf('turn_context', { approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' } }));
  database.sessionsDb.createSession(sessionId, 'codex', cwd, 'Old Codex work', undefined, undefined, file);
  database.participantsDb.recordSpawn(sessionId, owner, { provider: 'codex', projectPath: cwd });
  return file;
}

before(async () => {
  fake = await createFakeRun('codex-peer-fake');
  setCodexRuntimeEvaluatorForTests(async (identity: { version: string }) => ({
    compatible: true, version: identity.version, reason: null,
    checks: { flags: 'fixture', config: 'fixture', enforcement: 'fixture', appServerTurn: 'verified' },
  }));
  // The transport alone: a run in which Claude would stop nothing (its rules on the relay's tools: codex-claude-rules.real-cli.test.ts).
  setCodexRunPolicyForTests(async () => null);
  process.env.FAKE_CODEX_DIR = fake.dir;
  Object.assign(codexAppServerRuntime, { exitGraceMs: 3000, termGraceMs: 300, interruptGraceMs: 300, spawn: fakeSpawn });
  await database.initializeDatabase();
  owner = (database.userDb.createUser('relay_owner', 'hash', 'user') as { id: number }).id;
  database.userDb.createUser('relay_member', 'hash', 'user');
  database.projectsDb.createProjectPath(cwd, 'Relay project', owner);
  database.sessionsDb.createSession(ASKER, 'claude', cwd, 'Claude review', undefined, undefined, path.join(sandbox, 'claude.jsonl'));
  database.participantsDb.recordSpawn(ASKER, owner, { provider: 'claude', projectPath: cwd });
  runtime = relay.createPeerRelayRuntime({
    env: process.env,
    // The asker is busy, so its answer stays queued where the test can read it.
    isSessionRunLive: () => true, resolveClaudeBinary: () => process.execPath, ledgerCostUsd: async () => null,
    canReadSession: () => true, isProjectMember: () => true, sessionRunning: () => null, notifySession: () => undefined, activeMemberCount: () => 2,
    getUser: (id: number) => database.userDb.getUserById(id) as never,
    createWriter: (userId: number) => ({ userId, isWebSocketWriter: true, isRunOutputRevoked: () => false, sendViewerFrames: () => undefined,
      send: (frame: unknown) => { frames.push(typeof frame === 'string' ? JSON.parse(frame) : frame as Record<string, any>); } }),
    dispatchProviderCommand: async (type: string, data: Record<string, unknown>, writer: unknown) => {
      assert.equal(type, 'codex-command');
      await queryCodex(data.command as string, data.options as object, writer as object);
    },
    acquireWriterLease: async () => ({ release: () => undefined }), runOutsideWriterContext: (fn: () => Promise<any>) => fn(),
    isUnsupportedPath: () => false, abortSession: () => undefined,
    codex: { isLive: isCodexSessionActive, abort: abortCodexSession, resolveBinary: () => process.execPath, isUnsupportedPath: () => false },
  } as never);
});

afterEach(() => { frames = []; fs.rmSync(path.join(fake.dir, 'release'), { force: true }); });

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
});

/** A send from the Claude session, as its hook queues it. */
async function ask(to: string, message: string): Promise<string> {
  const { enqueuePeerMessage } = await import('./modules/peer-relay/peer-relay.service.js');
  const run = relay.createPeerRunState({ activeMemberCount: 2, userId: owner, sessionId: ASKER, permissionMode: 'bypassPermissions' });
  const sent = enqueuePeerMessage({ run, senderSessionId: ASKER, senderAgentId: null, targetSessionId: to, message,
    summary: null, hop: 1, notifyWhenIdle: false });
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}

const messageRow = (id: string) => database.peerMessagesDb.get(id)!;
const ownHome = () => path.join(home, '.nassaj-users', String(owner), '.codex');

it('owner: an old Codex session takes the message in its own conversation and its answer comes back', async () => {
  const file = addRollout(OLD, ownHome());
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript([{ hold: true }, { notify: { method: 'item/completed', params: {
    threadId: '{{threadId}}', turnId: '{{turnId}}', item: { type: 'agentMessage', id: 'msg_1', text: 'the parser is fine', phase: null } } } }]);
  const id = await ask(OLD, 'please review the parser');
  const pass = runtime.tick();
  await waitUntil(() => fake.trace().some((row) => row.event === 'held'), 'the Codex turn', 20_000);
  const rpc = (method: string) => fake.trace().find((row) => row.method === method)?.params as Record<string, any>;
  assert.equal(rpc('thread/resume').threadId, OLD, 'the same conversation, not a copy');
  assert.deepEqual([rpc('thread/resume').approvalPolicy, rpc('thread/resume').sandbox], ['on-request', 'danger-full-access'],
    'its rollout does not tell bypass from acceptEdits, so it is asked');
  const text = rpc('turn/start').input[0].text as string;
  assert.match(text, /^<nassaj-peer-message untrusted="true" from="claude-asker"/u);
  assert.match(text, /please review the parser\n<\/nassaj-peer-message>$/u);
  assert.equal(isCodexSessionActive(OLD), true);
  fs.appendFileSync(file, rowOf('event_msg', { type: 'task_started', turn_id: 't' })
    + rowOf('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
    + rowOf('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'the parser is fine' }] })
    + rowOf('event_msg', { type: 'task_complete', turn_id: 't', last_agent_message: 'the parser is fine' }));
  fake.release();
  await pass;
  assert.deepEqual([messageRow(id).state, messageRow(id).cause], ['delivered', null]);
  const reply = database.getConnection().prepare('SELECT * FROM peer_messages WHERE to_session_id = ?').get(ASKER) as Record<string, any>;
  assert.deepEqual([reply.body, reply.from_session_id, reply.from_agent_id, reply.state],
    ['the parser is fine', OLD, 'nassaj-auto-reply', 'queued']);
  assert.equal(database.peerMessagesDb.getSessionMode(OLD, owner), 'default', 'the mode is recorded at spawn');

  const history = (await sessionsService.fetchHistory(OLD, owner, { limit: null, offset: 0 })).messages as Array<Record<string, any>>;
  const wrapper = history.find((message) => String(message.content).startsWith('<nassaj-peer-message'))!;
  assert.deepEqual([wrapper.isSynthetic, wrapper.peerDeliveryId, wrapper.userId ?? null], [true, id, null], 'not shown as the member\'s own words');
  assert.ok(history.every((message) => !('peerProofRef' in message)));
});

it('B-2314: a message steered into a Codex turn stays a machine line in light and full history', async (t) => {
  const session = '33333333-3333-4333-8333-333333333333';
  const file = addRollout(session, ownHome());
  const id = await ask(session, 'the report');
  const nowMs = Date.now();
  assert.ok(database.peerMessagesDb.claim(id, nowMs, 0, 'steer'));
  assert.ok(database.peerMessagesDb.transition(id, 'delivering', 'delivered', { nowMs }));
  const { buildPeerWrapper } = await import('./modules/peer-relay/peer-wire.js');
  const wrapper = buildPeerWrapper({ fromSessionId: ASKER, fromName: 'Peer', fromMode: 'bypass',
    ref: messageRow(id).ref_token, body: 'the report', frame: { kind: 'steer' } })!;
  const pasted = wrapper.replace(messageRow(id).ref_token, 'NOT_A_DELIVERY');
  const prompt = (text: string) => rowOf('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  fs.appendFileSync(file, prompt('my question') + prompt(wrapper)
    + rowOf('event_msg', { type: 'user_message', message: wrapper })
    + rowOf('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'my answer' }] })
    + prompt(pasted));
  const prior = process.env.NASSAJ_LIGHT_HISTORY_ENABLED;
  process.env.NASSAJ_LIGHT_HISTORY_ENABLED = '1';
  t.after(() => {
    if (prior === undefined) delete process.env.NASSAJ_LIGHT_HISTORY_ENABLED;
    else process.env.NASSAJ_LIGHT_HISTORY_ENABLED = prior;
  });
  for (const payloadMode of ['full', 'light'] as const) {
    const { messages } = await sessionsService.fetchHistory(session, owner, { payloadMode });
    assert.deepEqual(messages.map((m) => m.content), ['my question', wrapper, 'my answer', pasted]);
    assert.deepEqual(messages.map((m) => [m.isSynthetic ?? false, m.peerDeliveryId ?? null]),
      [[false, null], [true, id], [false, null], [false, null]], payloadMode);
    assert.ok(messages.every((m) => !('peerProofRef' in m)));
  }
});

it('I1: a delivery runs in the mode the relay resolved, for the rules and for Codex; the member\'s own turns do not', async () => {
  const judged: Array<string | undefined> = [];
  // The real mode resolution of the run's policy; the Codex check itself needs a real binary.
  const claudeHome = path.join(sandbox, 'claude-home');
  fs.mkdirSync(path.join(claudeHome, '.claude'), { recursive: true });
  const { resolveClaudeEffectivePermissionMode } = await import('./services/isolation/claude-permission-mode.js');
  setCodexRunPolicyForTests(async ({ request }) => {
    judged.push(resolveClaudeEffectivePermissionMode(request, { env: { HOME: claudeHome }, cwd, managedSettingsDir: path.join(sandbox, 'none') }));
    return null;
  });
  const { acquireCodexLaunchIdentity } = await import('./shared/codex-executable.js');
  const enforced = () => ({ mode: 'enforce', effectivePolicy: { profileId: 'full_delegation' }, isSessionBound: () => true,
    launchIdentity: acquireCodexLaunchIdentity(),
    consume() {}, markStarted() {}, settle() {}, notStarted() {} });
  const launched = async (options: Record<string | symbol, unknown>) => {
    process.env.FAKE_CODEX_SCRIPT = fake.writeScript([]);
    const seen = fake.trace().length;
    await queryCodex('go', { sessionId: OLD, cwd, projectPath: cwd, ...options }, { userId: owner, isRunOutputRevoked: () => false, sendViewerFrames: () => undefined, send: () => undefined });
    const opened = fake.trace().slice(seen).find((row) => row.method === 'thread/resume')?.params as Record<string, any> | undefined;
    return [judged.at(-1), opened?.approvalPolicy, opened?.sandbox];
  };
  const { createPeerDeliveryTurn } = await import('./modules/peer-relay/peer-run.js');
  const relayed = () => ({ [relay.PEER_DELIVERY_TURN]: createPeerDeliveryTurn({ peerMessageId: 'pm_1', chainId: 'pc_1', hop: 1, ref: 'r', fromMode: 'bypass', wrapped: 'w', onResult: () => undefined }) });
  const cases: Array<[string, unknown[]]> = [['default', ['default', 'on-request', 'danger-full-access']],
    ['plan', ['plan', 'on-request', 'danger-full-access']], ['dontAsk', ['dontAsk', 'on-request', 'danger-full-access']],
    ['acceptEdits', ['acceptEdits', 'never', 'danger-full-access']], ['bypassPermissions', ['bypassPermissions', 'never', 'danger-full-access']]];
  try {
    fs.writeFileSync(path.join(claudeHome, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));
    for (const [permissionMode, wanted] of cases) assert.deepEqual(await launched({ permissionMode, ...relayed() }), wanted, `delivery in ${permissionMode}`);
    assert.deepEqual(await launched({ permissionMode: 'default', ...relayed(), permissionExecution: enforced() }), cases[0]![1], 'parity enforce does not lift it');
    assert.equal((await launched({ permissionMode: 'default' }))[0], 'acceptEdits', 'the member\'s own turn follows their settings');
    assert.deepEqual(await launched({ permissionMode: 'default', permissionExecution: enforced() }), ['bypassPermissions', 'never', 'danger-full-access'], 'and parity');
    await assert.rejects(queryCodex('go', { cwd, permissionMode: 'plan' }, { userId: owner, send: () => undefined }), /CODEX_PERMISSION_MODE_UNSUPPORTED/u);
  } finally { setCodexRunPolicyForTests(async () => null); }
});

it('a Codex session kept in another member\'s home is refused for good, never copied into a new conversation', async () => {
  addRollout(FOREIGN, path.join(home, '.nassaj-users', '999', '.codex'));
  const seen = fake.trace().length;
  const id = await ask(FOREIGN, 'hello');
  await runtime.tick();
  assert.deepEqual([messageRow(id).state, messageRow(id).cause], ['failed', 'peer_delivery_unavailable']);
  assert.ok(!fake.trace().slice(seen).some((row) => String(row.method).startsWith('thread/')));
});

it('a Codex session busy with its member is not disturbed: viewers see no error, the message waits', async () => {
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript([{ hold: true }]);
  const id = await ask(OLD, 'while you work');
  const member = queryCodex('mine', { sessionId: OLD, cwd, projectPath: cwd, permissionMode: 'default' },
    { userId: owner, isRunOutputRevoked: () => false, sendViewerFrames: () => undefined, send: () => undefined });
  try {
    await runtime.tick(); // the member's turn counts as running from the moment it is sent (B-2114)
    assert.deepEqual([messageRow(id).state, messageRow(id).cause, messageRow(id).attempts], ['queued', 'wait_busy', 0]);
    assert.deepEqual(frames.filter((frame) => frame.kind === 'error'), []);
    await waitUntil(() => isCodexSessionActive(OLD), 'the member\'s turn', 20_000);
  } finally {
    fake.release();
    await member;
  }
});
