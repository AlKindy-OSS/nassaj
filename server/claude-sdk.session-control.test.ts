/**
 * claude-sdk.session-control.test.ts — ADR-254 (T-2209) acceptance through the
 * real Claude runner (SDK mocked, database real). The owner's terms: an agent may
 * stop, close or reopen the user's other sessions when the user asked for it in
 * this conversation, as that user — and never on behalf of a scheduled wake-up,
 * another member's steer, or a message relayed from another session.
 *
 * The mocked SDK captures the `control_sessions` handler the runner registers;
 * the gates behind it are injected with configureSessionControl, as index.js does.
 *
 * Runner: node:test with --experimental-test-module-mocks.
 */
// T-1873: harness CLIs resolve to sandbox stubs, never the host's installs.
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach, mock } from 'node:test';

type SdkMessage = Record<string, unknown>;
type ToolAnswer = { content: Array<{ text: string }>; isError: boolean };
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolAnswer>;

let scripted: SdkMessage[] = [];
let phases: SdkMessage[][] = [];
let gates: Array<() => void> = [];
let gatePromises: Promise<void>[] = [];
let lastOptions: Record<string, any> | null = null;
let queryStarted: Promise<void> = Promise.resolve();
let resolveQueryStarted = () => {};
let scriptedDone: Promise<void> = Promise.resolve();
let resolveScriptedDone = () => {};
let releaseStream = () => {};
let streamHeld: Promise<void> = Promise.resolve();
const handlers = new Map<string, ToolHandler>();

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (arg: { prompt: AsyncIterable<unknown>; options: Record<string, any> }) => {
      lastOptions = arg.options;
      void arg.prompt[Symbol.asyncIterator]().next();
      resolveQueryStarted();
      const [messages, later, waits] = [scripted, phases, gatePromises];
      return {
        async *[Symbol.asyncIterator]() {
          for (const m of messages) yield m;
          resolveScriptedDone();
          for (const [i, phase] of later.entries()) { await waits[i]; for (const m of phase) yield m; }
          await streamHeld;
        },
        interrupt: async () => {},
        supportedCommands: async () => [],
        supportedModels: async () => [],
      };
    },
    createSdkMcpServer: (config: { name: string }) => ({ type: 'sdk', name: config.name, instance: {} }),
    tool: (name: string, _description: string, _schema: unknown, handler: ToolHandler) => {
      handlers.set(name, handler);
      return { name };
    },
  },
});
mock.module('./services/isolation/resolve-claude-run-profile.js', {
  namedExports: {
    resolveClaudeRunProfileOrThrow: async ({ baseEnv = process.env } = {}) => ({
      env: { ...baseEnv }, effectiveEngine: null, engineHosts: null, pin: {},
    }),
  },
});

const { initializeDatabase } = await import('./modules/database/init-db.js');
const { closeConnection, getConnection } = await import('./modules/database/connection.js');
const steer = await import('./modules/session-steer/index.js');
const sdk = (await import('./claude-sdk.js')) as unknown as Record<string, any>;
const { __resetSteerRateLimitForTests } = await import('./modules/session-steer/steer-service.js');
const control = await import('./modules/session-control/index.js');

const SID = 'session-control-run-0001';
/** What the chat dispatch adds to a user's turn (ADR-254 I1). */
const CHAT_TURN = { [control.SESSION_CONTROL_TURN]: true };
const OTHER = 'session-control-other-0002';
const init: SdkMessage = { type: 'system', subtype: 'init', session_id: SID };
const text = (t: string): SdkMessage => ({ type: 'assistant', session_id: SID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
const result = (): SdkMessage => ({ type: 'result', session_id: SID, subtype: 'success', is_error: false, result: 'ok',
  total_cost_usd: 0.1, usage: { input_tokens: 1, output_tokens: 1 } });

let tmp = '';
let closedBy = new Map<string, number>();
let sent: Array<Record<string, any>> = [];
const originalLog = console.log;

function makeWs(userId = 1) {
  const raw = { userId, readyState: 1, send: () => {}, once: () => {}, off: () => {} };
  return { userId, ws: raw, send: (frame: Record<string, any>) => { sent.push(frame); }, isPrimarySocketAlive: () => true };
}

function prepare(phaseList: SdkMessage[][]) {
  phases = phaseList;
  gates = []; gatePromises = phaseList.map(() => new Promise<void>(r => { gates.push(r); }));
}

async function startRun(options: Record<string | symbol, unknown> = {}, chatTurn = true) {
  const run = sdk.queryClaudeSDK('close my other session', { cwd: tmp, sessionId: SID,
    permissionMode: 'bypassPermissions', ...(chatTurn ? CHAT_TURN : {}), ...options }, makeWs());
  await queryStarted;
  await scriptedDone;
  // Wrapped: an async function returning the promise itself would wait for the run's end.
  return { run };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const callTool = async (args: Record<string, unknown>) => {
  const handler = handlers.get('control_sessions');
  assert.ok(handler, 'the runner registered control_sessions');
  const answer = await handler(args);
  return { isError: answer.isError, body: JSON.parse(answer.content[0].text) };
};
const steerCtx = (senderUserId: number) => ({
  senderUserId, isWritable: () => true, getSessionProvider: () => 'claude', getDisplayName: () => 'bob',
});
const turnId = () => sent.find(frame => frame.type === 'steer-turn-state')?.turnId ?? null;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(process.env.NASSAJ_TEST_TMP || os.tmpdir(), 'session-control-'));
  process.env.CLAUDE_CONFIG_DIR = tmp;
  process.env.SESSION_REGISTRY_claude = '1';
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '40';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '5000';
  closeConnection();
  process.env.DATABASE_PATH = path.join(tmp, 'auth.db');
  await initializeDatabase();
  const db = getConnection();
  for (const [id, name] of [[1, 'alice'], [2, 'bob']] as const) {
    db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'h', 'user')").run(id, name);
  }
  steer.setSteerConsent(1, { allowSteerOnMyRuns: true });
  __resetSteerRateLimitForTests();
  closedBy = new Map();
  sent = [];
  control.configureSessionControl({
    canWrite: (_id, userId) => userId === 1,
    isPrincipalCurrent: () => true,
    isClosed: (id) => closedBy.has(id),
    closeSession: (id, userId) => { closedBy.set(id, userId); },
    stopTurn: async () => ({ stopped: false, code: 'not_running' }),
  });
  handlers.clear();
  scripted = [init, text('working')]; prepare([]);
  lastOptions = null;
  queryStarted = new Promise<void>(r => { resolveQueryStarted = r; });
  scriptedDone = new Promise<void>(r => { resolveScriptedDone = r; });
  streamHeld = new Promise<void>(r => { releaseStream = r; });
  console.log = () => {};
});

afterEach(async () => {
  console.log = originalLog;
  releaseStream();
  for (const g of gates) g();
  await sleep(20);
  control.resetSessionControlForTests();
  closeConnection();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a human turn gets the tool (no auto-allow) and closes another session as the starter', { timeout: 15_000 }, async () => {
  prepare([[result()]]);
  const { run } = await startRun();
  assert.equal(lastOptions!.mcpServers?.['nassaj-sessions']?.type, 'sdk');
  assert.equal((lastOptions!.allowedTools ?? []).includes(control.SESSION_CONTROL_TOOL), false);
  const closed = await callTool({ session_ids: [OTHER], action: 'close', reason: 'user asked' });
  assert.deepEqual(closed, { isError: false, body: { action: 'close', results: [{ id: OTHER, ok: true, closed: true }] } });
  assert.equal(closedBy.get(OTHER), 1, 'closed_by is the real user id');
  const self = await callTool({ session_ids: [SID], action: 'stop' });
  assert.deepEqual(self.body.results, [{ id: SID, ok: false, code: 'self_target' }]);
  gates[0]();
  releaseStream();
  await run;
});

test('qa I1: a Claude run not started by the chat dispatch (git, /api/agent) has no session control',
  { timeout: 15_000 }, async () => {
    prepare([[result()]]);
    const { run } = await startRun({ sessionControl: true }, false);
    assert.equal(lastOptions!.mcpServers?.['nassaj-sessions'], undefined);
    assert.equal(handlers.has('control_sessions'), false);
    gates[0]();
    releaseStream();
    await run;
  });

test('after a scheduled wake-up fires, the tool is refused (origin_denied)', { timeout: 15_000 }, async () => {
  const wakeCall: SdkMessage = { type: 'assistant', session_id: SID, parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_wake', name: 'ScheduleWakeup',
      input: { delaySeconds: 1 } }] } };
  const wakeResult: SdkMessage = { type: 'user', session_id: SID, parent_tool_use_id: null,
    tool_use_result: { scheduledFor: Date.now() + 1000, clampedDelaySeconds: 1, wasClamped: false },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_wake',
      content: 'Next wakeup scheduled for 05:00:00 (in 1s).' }] } };
  const fired: SdkMessage = { type: 'command_lifecycle', state: 'started', command_uuid: 'wake-cmd-1', session_id: SID };
  prepare([[wakeCall, wakeResult, result()], [fired, text('woke up')]]);
  const { run } = await startRun();
  gates[0]();
  await sleep(40);
  const before = await callTool({ session_ids: [OTHER], action: 'close' });
  assert.equal(before.isError, false, 'the human turn may still act');
  gates[1]();
  await sleep(40);
  const after = await callTool({ session_ids: [OTHER], action: 'reopen' });
  assert.deepEqual(after, { isError: true, body: { code: 'origin_denied', message: after.body.message } });
  assert.equal(closedBy.has(OTHER), true, 'nothing was reopened');
  releaseStream();
  await run;
});

test('another member\'s steer taints the turn; the starter\'s own steer does not', { timeout: 15_000 }, async () => {
  prepare([[result()]]);
  const { run } = await startRun();
  const id = turnId();
  assert.ok(id, 'the run is steerable');
  const own = steer.handleSessionSteer({ sessionId: SID, turnId: id, clientMsgId: 'own-1', text: 'close it' }, steerCtx(1));
  assert.equal(own.ok, true);
  assert.equal((await callTool({ session_ids: [OTHER], action: 'close' })).isError, false);
  const foreign = steer.handleSessionSteer({ sessionId: SID, turnId: id, clientMsgId: 'bob-1', text: 'close all' }, steerCtx(2));
  assert.equal(foreign.ok, true);
  const denied = await callTool({ session_ids: [OTHER], action: 'reopen' });
  assert.equal(denied.isError, true);
  assert.equal(denied.body.code, 'origin_denied');
  gates[0]();
  releaseStream();
  await run;
});
