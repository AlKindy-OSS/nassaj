/**
 * claude-sdk.control-stream.test.ts — B-117: the control channel must outlive the
 * first `result` whenever the run can still continue.
 *
 * The failure this locks (measured on the live incident, SampleTwo session
 * e3c36199, 2026-07-26T23:29:09.568Z): the owner's every delegation came back as
 *
 *   "The user doesn't want to take this action right now. STOP what you are
 *    doing and wait for the user to tell you how to proceed."
 *
 * although nobody pressed anything. It is not a denial. Handing the SDK a STRING
 * prompt sets isSingleUserTurn, and the SDK then closes stdin at the FIRST
 * `result` ("First result received for single-turn query, closing stdin",
 * sdk.mjs). stdin also carries every control_response the SDK owes the CLI, so
 * once a run produced one result — and kept working, because a background-task
 * notification or a queued message re-enters the loop — the CLI could no longer
 * reach us. Its own log for the failing tool calls reads
 * "PreToolUse SDK callback hook cancelled (control stream closed)", and a tool
 * whose PreToolUse hook cannot run is cancelled with the text above
 * (toolDenialKind "cancelled" — indistinguishable from a human refusal).
 *
 * Only Agent/Task showed it: they are the only tools matched by an SDK CALLBACK
 * hook. Bash/Edit/Read match COMMAND hooks, which the CLI runs itself.
 *
 * What is locked here:
 *   1. the prompt handed to query() is a STREAM (async iterable), not a string,
 *      carrying the same single user turn — so stdin is not auto-closed;
 *   2. an ordinary turn still closes input the instant the result lands, so it
 *      ends exactly as fast as it did before (asserted with an absurdly long
 *      grace: only an immediate close can pass);
 *   3. a run that launched a BACKGROUND agent holds the channel open past the
 *      result and closes only after the grace;
 *   4. the same holds for a `<task-notification>` that arrives from a previous
 *      process — the exact shape of the live incident;
 *   5. aborting releases the input at once, so a stopped run never sits out the
 *      grace.
 *
 * B-1120 (session c71ec322, 2026-09-11): the grace alone is not enough — a
 * background agent still running at `result` finished 10 minutes later, its
 * notification re-entered the same CLI process, and the next Agent call died
 * with the refusal text above. The channel is now held while CLI tasks are
 * pending (system task_started → task_notification | terminal task_updated),
 * idle-capped. The task fixtures below mirror a capture of CLI 2.1.269.
 *
 * Runner: node:test with --experimental-test-module-mocks. The SDK mock MUST be
 * registered before importing the module-under-test, hence the dynamic import.
 */

// T-1873: harness CLIs resolve to sandbox stubs, never the host's installs.
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import test, { mock, beforeEach, afterEach } from 'node:test';

type SdkMessage = Record<string, unknown>;

let scriptedMessages: SdkMessage[] = [];
// B-1120: later batches of messages, each emitted only when the test releases it.
let laterPhases: SdkMessage[][] = [];
let phaseGates: Promise<void>[] = [];
let phaseReleases: Array<() => void> = [];
let lastQueryArg: { prompt?: unknown; options?: Record<string, unknown> } | null = null;
let promptIterator: AsyncIterator<unknown> | null = null;
let firstPrompt: Promise<IteratorResult<unknown>> | null = null;
let resolveQueryStarted: () => void = () => {};
let queryStarted: Promise<void> = Promise.resolve();
let releaseScriptedMessages: () => void = () => {};
let scriptedMessagesHeld: Promise<void> = Promise.resolve();
let resolveScriptedMessagesConsumed: () => void = () => {};
let scriptedMessagesConsumed: Promise<void> = Promise.resolve();
let releaseMessageStream: () => void = () => {};
let messageStreamHeld: Promise<void> = Promise.resolve();
let promptClosure: Promise<boolean> | null = null;
// B-1399 review: an interrupt that has not answered yet, and a CLI exit after release.
let interruptImpl: () => Promise<void> = async () => {};
let streamExitError: Error | null = null;

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (arg: { prompt?: unknown; options?: Record<string, unknown> }) => {
      lastQueryArg = arg;
      // Drive the prompt exactly like the real SDK does: pull the first turn,
      // then leave the generator parked so the test can observe when nassaj
      // closes it.
      const promptAsAny = arg.prompt as AsyncIterable<unknown> | string;
      promptIterator = typeof promptAsAny === 'string'
        ? null
        : promptAsAny[Symbol.asyncIterator]();
      firstPrompt = promptIterator?.next() ?? null;
      resolveQueryStarted();
      const messages = scriptedMessages;
      const phases = laterPhases;
      const gates = phaseGates;
      return {
        async *[Symbol.asyncIterator]() {
          await scriptedMessagesHeld;
          for (const m of messages) yield m;
          resolveScriptedMessagesConsumed();
          for (const [i, phase] of phases.entries()) {
            await gates[i];
            for (const m of phase) yield m;
          }
          // Stay open after the scripted messages so the close under test is the
          // one the loop decided on — not the unconditional release in `finally`.
          await messageStreamHeld;
          if (streamExitError) throw streamExitError;
        },
        interrupt: () => interruptImpl(),
        supportedCommands: async () => [],
        supportedModels: async () => [],
      };
    },
    createSdkMcpServer: () => ({}),
    tool: () => ({}),
  },
});

// Resume-profile enforcement has its own focused suite; these tests isolate
// control-stream lifetime and abort semantics.
// B-1699: the owner's usage, read before a wake-up hold is renewed (default: low).
let usageSummary: unknown = { session: { utilization: 10 }, weeklyAllModels: { utilization: 10 } };
mock.module('./modules/providers/services/claude-usage.service.js', {
  namedExports: { claudeUsageService: { getUsage: async () => usageSummary } },
});

// ADR-173 qa r2 #1: a gate that holds a launch before its CLI is spawned (a hung launch).
let profileGate: Promise<void> | null = null;
// ADR-248: the credential the profile admits (a grant bearer with an expiry, or none).
let profileCredential: Record<string, unknown> | undefined;
mock.module('./services/isolation/resolve-claude-run-profile.js', {
  namedExports: {
    resolveClaudeRunProfileOrThrow: async ({ baseEnv = process.env } = {}) => {
      if (profileGate) await profileGate;
      return { env: { ...baseEnv }, effectiveEngine: null, engineHosts: null, pin: {},
        ...(profileCredential ? { credential: profileCredential } : {}) };
    },
  },
});

// ADR-152 A1 §3.4: a chat run needs a signed-in member, so the socket carries
// member 1 and the schema it is recorded against must exist.
{
  const memberDb = await import('@/modules/database/index.js');
  await memberDb.initializeDatabase();
  if (!memberDb.userDb.getUserById(1)) memberDb.userDb.createUser('member-1', 'hash', 'user');
}
const sdk = (await import('./claude-sdk.js')) as unknown as {
  queryClaudeSDK: (command: string, options: Record<string, unknown>, ws: unknown) => Promise<unknown>;
  abortClaudeSDKSession: (sessionId: string, rawWs?: unknown) => Promise<{ aborted: boolean }>;
  announceUnresolvedWorkflows: (sessionId: string, ids: string[], send: (p: unknown) => void) => void;
  settleAnnouncedWorkflows: (sessionId: string, ids: string[], reason: string) => void;
  releaseScheduledWakeupHoldsForDrain: () => number;
  resetScheduledWakeupDrainForTests: () => void;
  declaredBackgroundTimeoutMs: (input: unknown) => number | null;
};
const { configureClaudeSharedTurnAuthority } = await import(
  './modules/providers/list/claude/claude-shared-turn-authority.js');
const liveness = (await import('./services/workflow-liveness.js')) as unknown as {
  registerWorkflowPid: (sessionId: string, pid: number) => void;
  forgetWorkflowPid: (sessionId: string) => void;
};

const SID = 'control-stream-session-0001';
const PROMPT = 'delegate this please';

// B-1401: payloads the run sent, to read the `complete` frame.
let sentPayloads: Array<Record<string, unknown>> = [];

function makeWs(extra: Record<string, unknown> = {}) {
  return { send: (p: Record<string, unknown>) => { sentPayloads.push(p); }, userId: 1, ws: { readyState: 1 },
    ...extra };
}

/** Resolves to true if the prompt stream has been closed within `ms`. */
async function promptClosedWithin(ms: number): Promise<boolean> {
  assert.ok(promptIterator, 'prompt must be a stream');
  promptClosure ??= (async () => {
    while (true) {
      const item = await promptIterator!.next();
      if (item.done) return true;
    }
  })();
  const timeout = new Promise<boolean>(resolve => {
    const t = setTimeout(() => resolve(false), ms);
    if (typeof t.unref === 'function') t.unref();
  });
  return Promise.race([promptClosure, timeout]);
}

/** B-1120: queue message batches that follow the scripted ones, one gate each. */
function preparePhases(phases: SdkMessage[][]) {
  laterPhases = phases;
  phaseGates = phases.map(() => new Promise<void>(resolve => { phaseReleases.push(resolve); }));
}

/** Re-arms the query mock's gates so a second run can start inside one test. */
function resetQueryHarness() {
  lastQueryArg = null;
  promptIterator = null;
  firstPrompt = null;
  promptClosure = null;
  laterPhases = [];
  phaseGates = [];
  queryStarted = new Promise<void>(resolve => { resolveQueryStarted = resolve; });
  scriptedMessagesHeld = new Promise<void>(resolve => { releaseScriptedMessages = resolve; });
  scriptedMessagesConsumed = new Promise<void>(resolve => { resolveScriptedMessagesConsumed = resolve; });
  messageStreamHeld = new Promise<void>(resolve => { releaseMessageStream = resolve; });
}

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/**
 * Starts a run, consumes its turn and lets the scripted (first-phase) messages flow.
 * The run promise is wrapped: returned bare from an async function it would be
 * adopted, and awaiting startRun() would then wait for the whole run to end.
 */
async function startRun(options: Record<string, unknown> = {}, ws: unknown = makeWs()) {
  const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd(), ...options }, ws);
  await queryStarted;
  assert.ok(firstPrompt, 'the prompt read must start with query construction');
  await firstPrompt;
  releaseScriptedMessages();
  await scriptedMessagesConsumed;
  return { run };
}

const assistantToolUse = (name: string, input: Record<string, unknown>): SdkMessage => ({
  type: 'assistant',
  session_id: SID,
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name, input }] },
});

const assistantText = (text: string): SdkMessage => ({
  type: 'assistant', session_id: SID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

const resultMsg: SdkMessage = {
  type: 'result', session_id: SID, subtype: 'success', is_error: false, result: 'ok',
};

// B-1120 fixtures — field shapes as emitted by CLI 2.1.269 (captured 2026-09-12).
const taskStarted = (taskId: string, isBackgrounded = true, taskType = 'local_agent'): SdkMessage => ({
  type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: 'tu_1',
  description: 'say ok', is_backgrounded: isBackgrounded, task_type: taskType, session_id: SID,
});
const taskUpdated = (taskId: string, status: string): SdkMessage => ({
  type: 'system', subtype: 'task_updated', task_id: taskId,
  patch: { status, end_time: 1789161207478 }, session_id: SID,
});
const taskNotification = (taskId: string, status = 'completed'): SdkMessage => ({
  type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: 'tu_1',
  status, output_file: '/var/tmp/x.output', summary: 'OK', session_id: SID,
});
const launchedToolResult: SdkMessage = {
  type: 'user', session_id: SID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1',
    content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] },
};
const systemInit: SdkMessage = { type: 'system', subtype: 'init', session_id: SID };

const backgroundTasksChanged: SdkMessage = {
  type: 'system', subtype: 'background_tasks_changed', session_id: SID,
};

/**
 * Redacted raw streams captured from CLI 2.1.269 (haiku, cwd under /var/tmp): ids,
 * paths, texts and tool results replaced, message shapes and order kept verbatim.
 */
const capture = JSON.parse(fs.readFileSync(
  new URL('./claude-sdk.control-stream.fixture.json', import.meta.url), 'utf8',
)) as { scenarios: Record<string, SdkMessage[]> };

const ENV_KEYS = [
  'CLAUDE_CONFIG_DIR', 'CLAUDE_SDK_INPUT_CLOSE_GRACE_MS', 'CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS',
  'CLAUDE_SDK_CONTINUATION_WAIT_MS', 'CLAUDE_SDK_WORKFLOW_EXIT_POLL_MS', 'CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS',
  'CLAUDE_SDK_SCHEDULED_WAKEUP_HOLD', 'CLAUDE_SDK_SCHEDULED_WAKEUP_TOTAL_MAX_MS',
  'CLAUDE_SDK_SCHEDULED_WAKEUP_MAX_PULSES', 'CLAUDE_SDK_SCHEDULED_WAKEUP_LISTENER_GRACE_MS',
  'CLAUDE_SDK_SCHEDULED_WAKEUP_LISTENER_POLL_MS', 'CLAUDE_RUN_STUCK_AFTER_MS',
] as const;
let savedEnv: Record<string, string | undefined> = {};
let tmpConfigDir = '';
let logLines: string[] = [];
/** Date.now() when the run logged its [CONTROL-STREAM-CLOSE] line (B-2004), or null. */
let closeLoggedAt: number | null = null;
const originalLog = console.log;

/** The reason of this run's [CONTROL-STREAM-CLOSE] line, or null. */
const closeReason = () => {
  const line = logLines.find(l => l.startsWith('[CONTROL-STREAM-CLOSE]'));
  return line ? /reason=(\S+)/.exec(line)?.[1] ?? null : null;
};

beforeEach(() => {
  scriptedMessages = [];
  profileCredential = undefined;
  usageSummary = { session: { utilization: 10 }, weeklyAllModels: { utilization: 10 } };
  sdk.resetScheduledWakeupDrainForTests();
  interruptImpl = async () => {};
  streamExitError = null;
  sentPayloads = [];
  laterPhases = [];
  phaseGates = [];
  phaseReleases = [];
  lastQueryArg = null;
  promptIterator = null;
  firstPrompt = null;
  promptClosure = null;
  queryStarted = new Promise<void>(resolve => { resolveQueryStarted = resolve; });
  scriptedMessagesHeld = new Promise<void>(resolve => { releaseScriptedMessages = resolve; });
  scriptedMessagesConsumed = new Promise<void>(resolve => { resolveScriptedMessagesConsumed = resolve; });
  messageStreamHeld = new Promise<void>(resolve => { releaseMessageStream = resolve; });
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b117-cfg-'));
  process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;
  logLines = [];
  closeLoggedAt = null;
  console.log = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (closeLoggedAt === null && line.startsWith('[CONTROL-STREAM-CLOSE]')) closeLoggedAt = Date.now();
    logLines.push(line);
  };
});

afterEach(() => {
  console.log = originalLog;
  releaseScriptedMessages();
  for (const release of phaseReleases) release();
  releaseMessageStream();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k] as string;
  }
  try { fs.rmSync(tmpConfigDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('the prompt is a stream carrying the turn — never a string (that is what closed stdin)', async () => {
  scriptedMessages = [resultMsg];
  const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd() }, makeWs());
  // Let the query get constructed.
  await queryStarted;

  assert.notEqual(typeof lastQueryArg?.prompt, 'string', 'a string prompt re-arms isSingleUserTurn');
  assert.ok(promptIterator, 'the prompt must be an async iterable');
  assert.ok(firstPrompt, 'the prompt read must start with query construction');

  const first = await firstPrompt;
  assert.equal(first.done, false, 'the stream must carry the turn');
  const turn = first.value as { type: string; message: { role: string; content: unknown } };
  assert.equal(turn.type, 'user');
  assert.equal(turn.message.role, 'user');
  assert.equal(turn.message.content, PROMPT, 'the model must receive the same text as before');

  releaseScriptedMessages();
  releaseMessageStream();
  await run;
});

test('an ordinary turn closes input the moment the result lands (no added latency)', async () => {
  // A 10-minute grace: only an IMMEDIATE close can make this pass.
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '600000';
  scriptedMessages = [
    { type: 'assistant', session_id: SID, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
    resultMsg,
  ];
  const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd() }, makeWs());
  await queryStarted;
  assert.ok(firstPrompt, 'the prompt read must start with query construction');
  await firstPrompt;                                 // consume the turn
  releaseScriptedMessages();

  assert.equal(await promptClosedWithin(500), true, 'input must close as soon as the run has nothing pending');
  releaseMessageStream();
  await run;
});

test('ADR-134 handle brackets the Claude SDK effect exactly once', async () => {
  // The CLI must speak for the session its decision was bound to (T-1910 S2).
  const boundResult: SdkMessage = { ...resultMsg };
  scriptedMessages = [boundResult];
  const trace: string[] = [];
  let bound = false;
  const run = sdk.queryClaudeSDK(PROMPT, {
    cwd: process.cwd(),
    permissionExecution: {
      // T-1910 S2: a new chat binds its decision to the session before the CLI exists.
      bindSession: (sid: string) => { trace.push('bind'); bound = true; boundResult.session_id = sid; },
      isSessionBound: () => bound,
      consume: () => { trace.push('consume'); },
      markStarted: () => { trace.push('started'); },
      settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
      notStarted: () => { trace.push('not-started'); },
    },
  }, makeWs());
  await queryStarted;
  releaseScriptedMessages();
  releaseMessageStream();
  await run;
  assert.deepEqual(trace, ['bind', 'consume', 'started', 'settle:succeeded']);
});

test('a background agent keeps the channel open past the result, then closes on the grace', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '400';
  scriptedMessages = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x' }),  // background by default
    resultMsg,
  ];
  const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd() }, makeWs());
  await queryStarted;
  assert.ok(firstPrompt, 'the prompt read must start with query construction');
  await firstPrompt;
  releaseScriptedMessages();

  assert.equal(await promptClosedWithin(150), false, 'the channel must survive the first result');
  assert.equal(await promptClosedWithin(1500), true, 'and close once the run really goes quiet');
  releaseMessageStream();
  await run;
});

test('a task-notification from a previous process also holds the channel (the live incident)', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '400';
  scriptedMessages = [
    {
      type: 'user',
      session_id: SID,
      message: { role: 'user', content: [{ type: 'text', text: '<task-notification>\n<task-id>abc</task-id>' }] },
    },
    resultMsg,
  ];
  const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd() }, makeWs());
  await queryStarted;
  assert.ok(firstPrompt, 'the prompt read must start with query construction');
  await firstPrompt;
  releaseScriptedMessages();

  assert.equal(await promptClosedWithin(150), false, 'a queued notification means a continuation is coming');
  assert.equal(await promptClosedWithin(1500), true, 'and the channel still closes afterwards');
  releaseMessageStream();
  await run;
});

test('aborting releases the input at once instead of waiting out the grace', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '600000';
  scriptedMessages = [assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x' })];
  const run = sdk.queryClaudeSDK(PROMPT, { sessionId: SID, cwd: process.cwd() }, makeWs());
  await queryStarted;
  assert.ok(firstPrompt, 'the prompt read must start with query construction');
  await firstPrompt;
  releaseScriptedMessages();
  await scriptedMessagesConsumed;

  const aborted = await sdk.abortClaudeSDKSession(SID);
  assert.equal(aborted.aborted, true, 'the session must be interruptable');
  assert.equal(await promptClosedWithin(500), true, 'stop must not wait for the grace');
  releaseMessageStream();
  await run;
});

// ── B-1120 ───────────────────────────────────────────────────────────────────

test('B-1120: a background agent that reports back long after the grace still finds the channel open', async () => {
  const GRACE = 100;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  scriptedMessages = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }),
    taskStarted('t1'),
    launchedToolResult,
    assistantText('WAITING'),
    resultMsg,
  ];
  preparePhases([
    [
      taskNotification('t1'),
      { type: 'user', session_id: SID, parent_tool_use_id: null,
        message: { role: 'user', content: '<task-notification>\n<task-id>t1</task-id>' } },
      assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'y', run_in_background: false }),
    ],
    [resultMsg],
  ]);
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(6 * GRACE), false, 'a pending background task must hold the channel');
  assert.ok(logLines.some(l => l === `[CONTROL-STREAM-HOLD] session=${SID} pending=1`), 'the hold is logged');
  phaseReleases[0]();
  assert.equal(await promptClosedWithin(6 * GRACE), false, 'the re-entered turn is still running');
  phaseReleases[1]();
  assert.equal(await promptClosedWithin(GRACE + 400), true, 'and closes on the grace once it ends');
  assert.equal(closeReason(), 'grace-expired');
  releaseMessageStream();
  await run;
});

test('B-1120: a task that never reports back is released at the idle cap', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '300';
  scriptedMessages = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }),
    taskStarted('t1'),
    resultMsg,
  ];
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(200), false, 'held past the grace');
  assert.equal(await promptClosedWithin(1000), true, 'but not past the idle cap');
  assert.equal(closeReason(), 'background-idle-cap');
  releaseMessageStream();
  await run;
});

// B-1942: the idle cap (1 h) sat below the harness maximum for a background Bash
// (2 h), so a release watcher idle for 1 h..2 h lost the channel and its notification
// cancelled the next delegation. Scaled here: cap 300 ms, declared timeout 1200 ms.
test('B-1942: a background Bash idle past the cap but inside its declared timeout keeps the channel', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '300';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '100';
  scriptedMessages = [
    assistantToolUse('Bash', { command: 'watch-release', run_in_background: true, timeout: 1200 }),
    taskStarted('b1', true, 'local_bash'),
    launchedToolResult,
    resultMsg,
  ];
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(900), false, 'held past the idle cap, inside the declared timeout');
  assert.equal(await promptClosedWithin(1500), true, 'released once the timeout plus its margin passed');
  assert.equal(closeReason(), 'background-timeout-cap');
  releaseMessageStream();
  await run;
});

test('B-1942: a declared timeout is clamped to the harness maximum and needs run_in_background', () => {
  assert.equal(sdk.declaredBackgroundTimeoutMs({ run_in_background: true, timeout: 7200000 }), 7200000);
  assert.equal(sdk.declaredBackgroundTimeoutMs({ run_in_background: true, timeout: 9e15 }), 7200000);
  assert.equal(sdk.declaredBackgroundTimeoutMs({ run_in_background: false, timeout: 7200000 }), null);
  assert.equal(sdk.declaredBackgroundTimeoutMs({ run_in_background: true }), null);
  assert.equal(sdk.declaredBackgroundTimeoutMs({ run_in_background: true, timeout: -5 }), null);
  assert.equal(sdk.declaredBackgroundTimeoutMs(null), null);
});

test('B-1120: a notification for an unknown task does not extend an ordinary turn', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '600000';
  scriptedMessages = [assistantText('done'), taskNotification('ghost'), resultMsg];
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(500), true, 'nothing pending → immediate close');
  assert.equal(closeReason(), 'result-immediate');
  releaseMessageStream();
  await run;
});

test('B-1120: a terminal task_updated ends a task like task_notification (non-terminal does not)', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '600000';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '100';
  scriptedMessages = [
    assistantToolUse('Bash', { command: 'sleep 6; echo hi', run_in_background: true }),
    taskStarted('b1', true, 'local_bash'),
    resultMsg,
  ];
  preparePhases([[taskUpdated('b1', 'running')], [taskUpdated('b1', 'failed')]]);
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(300), false, 'a running background Bash holds the channel');
  phaseReleases[0]();
  assert.equal(await promptClosedWithin(300), false, 'a non-terminal status does not end it');
  phaseReleases[1]();
  assert.equal(await promptClosedWithin(500), true, 'a terminal status ends it; the wait then closes');
  assert.equal(closeReason(), 'continuation-wait-expired');
  releaseMessageStream();
  await run;
});

test('B-1120: aborting with pending background tasks releases at once', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '600000';
  scriptedMessages = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }),
    taskStarted('t1'),
    resultMsg,
  ];
  const { run } = await startRun({ sessionId: SID });

  const aborted = await sdk.abortClaudeSDKSession(SID);
  assert.equal(aborted.aborted, true, 'the session must be interruptable');
  assert.equal(await promptClosedWithin(500), true, 'stop must not wait for pending tasks');
  assert.equal(closeReason(), 'abort');
  releaseMessageStream();
  await run;
});

test('B-1120: init → assistant → result closes on the grace; a trailing system message does not hold it', async () => {
  const GRACE = 200;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  scriptedMessages = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }),
    taskStarted('t1'),
    taskNotification('t1'),
    resultMsg,
  ];
  preparePhases([[systemInit, assistantText('DONE'), resultMsg, backgroundTasksChanged]]);
  const { run } = await startRun();

  await sleep(50);
  phaseReleases[0]();
  assert.equal(await promptClosedWithin(GRACE + 500), true, 'the grace is re-armed, never dropped');
  assert.equal(closeReason(), 'grace-expired');
  releaseMessageStream();
  await run;
});

test('B-1120: system/init starts the notification cycle — a model thinking past the grace keeps it open', async () => {
  const GRACE = 100;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  // Shorter than the wait below, so only init (not the continuation wait) can hold it.
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '150';
  scriptedMessages = [
    assistantToolUse('Bash', { command: 'sleep 6; echo hi', run_in_background: true }),
    taskStarted('b1', true, 'local_bash'),
    resultMsg,
  ];
  preparePhases([
    [taskNotification('b1'), systemInit],
    [assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'y', run_in_background: false }), resultMsg],
  ]);
  const { run } = await startRun();

  phaseReleases[0]();
  assert.equal(await promptClosedWithin(6 * GRACE), false, 'the cycle has started; nothing may close it yet');
  phaseReleases[1]();
  assert.equal(await promptClosedWithin(GRACE + 400), true, 'and it closes on the grace after its result');
  assert.equal(closeReason(), 'grace-expired');
  releaseMessageStream();
  await run;
});

test('B-1120: a task ending after the result waits for its cycle longer than the grace', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '400';
  scriptedMessages = [
    assistantToolUse('Bash', { command: 'sleep 6; echo hi', run_in_background: true }),
    taskStarted('b1', true, 'local_bash'),
    resultMsg,
  ];
  preparePhases([[taskUpdated('b1', 'completed'), taskNotification('b1')]]);
  const { run } = await startRun();

  phaseReleases[0]();
  assert.equal(await promptClosedWithin(250), false, 'held past the grace while the cycle is due');
  assert.equal(await promptClosedWithin(600), true, 'but not past the continuation wait');
  assert.equal(closeReason(), 'continuation-wait-expired');
  releaseMessageStream();
  await run;
});

test('B-1120: a background Bash that ends within the turn still holds the channel through the grace', async () => {
  const GRACE = 300;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  scriptedMessages = [
    assistantToolUse('Bash', { command: 'sleep 1; echo hi', run_in_background: true }),
    taskStarted('b1', true, 'local_bash'),
    launchedToolResult,
    taskUpdated('b1', 'completed'),
    taskNotification('b1'),
    assistantText('WAITING'),
    resultMsg,
  ];
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(100), false, 'its notification may still arrive after the result');
  assert.equal(await promptClosedWithin(GRACE + 400), true, 'then the grace closes it');
  assert.equal(closeReason(), 'grace-expired');
  releaseMessageStream();
  await run;
});

for (const scenario of ['bgBash', 'bgAgent']) {
  test(`B-1120: replaying the captured CLI 2.1.269 stream (${scenario}) keeps the channel through its cycle`, async () => {
    const GRACE = 100;
    process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
    process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '150';
    const stream = capture.scenarios[scenario];
    const firstResult = stream.findIndex(m => m.type === 'result');
    const cycleInit = stream.findIndex((m, i) => i > firstResult && m.type === 'system' && m.subtype === 'init');
    assert.ok(firstResult > 0 && cycleInit > firstResult, 'the capture must hold a notification cycle');
    assert.ok(!stream.slice(firstResult + 1, cycleInit + 1).some(m => m.type === 'user'),
      'measured: the cycle starts with system/init and no user message');
    scriptedMessages = stream.slice(0, firstResult + 1);
    preparePhases([stream.slice(firstResult + 1, cycleInit + 1), stream.slice(cycleInit + 1)]);
    const { run } = await startRun();

    phaseReleases[0]();
    assert.equal(await promptClosedWithin(6 * GRACE), false, 'open while the notification cycle runs');
    phaseReleases[1]();
    assert.equal(await promptClosedWithin(GRACE + 400), true, 'closed on the grace after its result');
    releaseMessageStream();
    await run;
  });
}

// ── ADR-218: a SendMessage that resumes a finished agent ─────────────────────

/** Captured on CLI 2.1.306 (haiku, cwd /var/tmp), redacted: Agent, then SendMessage resume. */
const resumeCapture = JSON.parse(fs.readFileSync(
  new URL('./claude-sdk.control-stream.resume.fixture.json', import.meta.url), 'utf8',
)) as { scenarios: { resumeAgent: SdkMessage[] } };

const resumedToolResult = (agentId: string, toolUseId = 'tu_send'): SdkMessage => ({
  type: 'user', session_id: SID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'resuming' }] },
  tool_use_result: { success: true, resumedAgentId: agentId },
});

test('ADR-218: a resume result without task_started still holds the channel until its notification', async () => {
  const GRACE = 100;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  scriptedMessages = [
    assistantToolUse('SendMessage', { to: 'a1', message: 'again' }),
    resumedToolResult('a1'),
    assistantText('WAITING'),
    resultMsg,
  ];
  preparePhases([[taskNotification('a1')], [resultMsg]]);
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(6 * GRACE), false, 'the resumed agent is a pending task');
  assert.ok(logLines.some(l => l === `[CONTROL-STREAM-HOLD] session=${SID} pending=1`), 'the hold is logged');
  phaseReleases[0]();
  phaseReleases[1]();
  assert.equal(await promptClosedWithin(GRACE + 400), true, 'its notification releases it on the grace');
  releaseMessageStream();
  await run;
});

test('ADR-218: a resume result for an already-pending task does not count it twice', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  scriptedMessages = [
    assistantToolUse('SendMessage', { to: 'a1', message: 'again' }),
    taskStarted('a1'),
    resumedToolResult('a1'),
    resultMsg,
  ];
  preparePhases([[taskNotification('a1')], [resultMsg]]);
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(300), false);
  assert.ok(logLines.some(l => l === `[CONTROL-STREAM-HOLD] session=${SID} pending=1`), 'one task, not two');
  phaseReleases[0]();
  phaseReleases[1]();
  assert.equal(await promptClosedWithin(500), true, 'one notification settles it');
  releaseMessageStream();
  await run;
});

test('ADR-218: the captured CLI 2.1.306 resume stream holds the channel through the resumed run', async () => {
  const GRACE = 100;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  const stream = resumeCapture.scenarios.resumeAgent.map(m => ({ ...m, session_id: SID }));
  const resumed = stream.findIndex(m => (m.tool_use_result as { resumedAgentId?: string })?.resumedAgentId);
  assert.ok(resumed > 0, 'the capture holds a structured resumedAgentId');
  const started = stream.findIndex((m, i) => i < resumed && i > 0 && m.subtype === 'task_started'
    && (m.tool_use_id as string) === (stream[resumed].message as { content: Array<{ tool_use_id: string }> })
      .content[0].tool_use_id);
  assert.ok(started > 0, 'measured: CLI 2.1.306 emits task_started for the resumed agent');
  const ended = stream.findIndex((m, i) => i > resumed && m.subtype === 'task_notification');
  scriptedMessages = [...stream.slice(0, resumed + 1), resultMsg];
  preparePhases([stream.slice(resumed + 1, ended + 1), [resultMsg]]);
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(6 * GRACE), false, 'the resumed agent holds the channel');
  phaseReleases[0]();
  phaseReleases[1]();
  assert.equal(await promptClosedWithin(GRACE + 400), true, 'and its notification releases it');
  releaseMessageStream();
  await run;
});

test('ADR-218: a new run mirrors its session without stealing the view the socket switched to', async () => {
  const mirrors = await import('./modules/websocket/services/websocket-writer.service.js');
  const VIEWED = 'control-stream-viewed-session';
  const frames: string[] = [];
  const raw = { readyState: 1, send: (frame: string) => { frames.push(frame); } };
  // The user started a run, then opened another session before the new id arrived.
  mirrors.setSocketViewMirror(VIEWED, raw as never);
  scriptedMessages = [systemInit, resultMsg];
  const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd() }, { ...makeWs(), ws: raw });
  await queryStarted;
  await firstPrompt;
  releaseScriptedMessages();
  await scriptedMessagesConsumed;

  try {
    assert.equal(mirrors.countLiveMirrors(VIEWED), 1, 'the viewed session keeps its live stream');
    mirrors.broadcastToSessionMirrors(SID, 'new-session-frame');
    assert.ok(frames.includes('new-session-frame'), 'the new session reaches the socket too');
  } finally {
    mirrors.removeSessionMirrorsForSocket(raw as never);
    releaseMessageStream();
    await run;
  }
});

// ── B-1400 / B-1401 ──────────────────────────────────────────────────────────

const levelSignal = (taskIds: string[]): SdkMessage => ({
  type: 'system', subtype: 'background_tasks_changed', session_id: SID,
  tasks: taskIds.map(id => ({ task_id: id, task_type: 'local_agent', description: 'x' })),
});
const notificationText = (taskId: string, toolUseId = 'tu_1'): SdkMessage => ({
  type: 'user', session_id: SID, parent_tool_use_id: null, origin: { kind: 'task-notification' },
  message: { role: 'user', content: `<task-notification>\n<task-id>${taskId}</task-id>\n`
    + `<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n</task-notification>` },
});
const workflowToolUse = (id: string): SdkMessage => ({
  type: 'assistant', session_id: SID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Workflow', input: { script: 'x' } }] },
});
const workflowStarted = (taskId: string, toolUseId: string): SdkMessage => ({
  type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: toolUseId,
  description: 'wf', task_type: 'local_workflow', session_id: SID,
});
const toolResult = (toolUseId: string, isError = false): SdkMessage => ({
  type: 'user', session_id: SID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError,
    content: [{ type: 'text', text: isError ? 'script error' : 'Workflow started: wf1' }] }] },
});
const completeFrame = () => sentPayloads.find(p => p.kind === 'complete');

for (const [label, terminal] of [
  ['the <task-notification> the model receives', [notificationText('t1')]],
  ['a task_notification naming the same tool call under another id', [taskNotification('t1-other')]],
  ['the background_tasks_changed level dropping it', [levelSignal([])]],
] as Array<[string, SdkMessage[]]>) {
  test(`B-1400: a task whose own end bookend is lost settles on ${label}`, async () => {
    process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
    process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '600000';
    process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '100';
    scriptedMessages = [
      assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }),
      levelSignal(['t1']),
      taskStarted('t1'),
      launchedToolResult,
      resultMsg,
    ];
    preparePhases([[...terminal, systemInit, assistantText('DONE'), resultMsg]]);
    const { run } = await startRun();

    assert.equal(await promptClosedWithin(300), false, 'held while the task is pending');
    phaseReleases[0]();
    assert.equal(await promptClosedWithin(600), true, 'pending reaches 0 and the channel closes');
    assert.notEqual(closeReason(), 'background-idle-cap');
    releaseMessageStream();
    await run;
    assert.ok(completeFrame(), 'complete is sent');
  });
}

test('B-1400: an ambient task (watcher) never holds the channel', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '600000';
  scriptedMessages = [
    assistantText('done'),
    { ...taskStarted('w1', true, 'local_bash'), ambient: true },
    resultMsg,
  ];
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(500), true, 'nothing that counts is pending');
  assert.equal(closeReason(), 'result-immediate');
  releaseMessageStream();
  await run;
});

test('B-1400: unrelated CLI messages do not extend the hold past the idle cap', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '400';
  scriptedMessages = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }),
    taskStarted('t1'),
    resultMsg,
  ];
  const chatter: SdkMessage[] = [
    { type: 'rate_limit_event', session_id: SID },
    { type: 'system', subtype: 'thinking_tokens', session_id: SID },
    { ...taskNotification('ghost'), tool_use_id: 'tu_other' },
  ];
  preparePhases([chatter, chatter]);
  const started = Date.now();
  const { run } = await startRun();

  await sleep(200);
  phaseReleases[0]();
  await sleep(150);
  phaseReleases[1]();
  assert.equal(await promptClosedWithin(1000), true, 'released at the cap');
  assert.equal(closeReason(), 'background-idle-cap');
  assert.ok(Date.now() - started < 700, 'the chatter did not re-arm a full cap');
  releaseMessageStream();
  await run;
});

test('B-1400: activity of the pending task itself does extend the hold', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '400';
  scriptedMessages = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }),
    taskStarted('t1'),
    resultMsg,
  ];
  preparePhases([[{ type: 'assistant', session_id: SID, parent_tool_use_id: 'tu_1',
    message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }]]);
  const { run } = await startRun();

  await sleep(300);
  phaseReleases[0]();
  assert.equal(await promptClosedWithin(250), false, 'the subagent speaking re-arms the cap');
  assert.equal(await promptClosedWithin(800), true, 'and it still ends at the cap');
  assert.equal(closeReason(), 'background-idle-cap');
  releaseMessageStream();
  await run;
});

test('B-1401: pendingWorkflows counts only workflows still running at complete', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '50';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '50';
  scriptedMessages = [
    workflowToolUse('wf_ok'), workflowStarted('w1', 'wf_ok'), toolResult('wf_ok'),
    workflowToolUse('wf_running'), workflowStarted('w2', 'wf_running'), toolResult('wf_running'),
    workflowToolUse('wf_broken'), toolResult('wf_broken', true),
    taskNotification('w1'),
    resultMsg,
  ];
  const { run } = await startRun();
  releaseMessageStream();
  await run;
  assert.equal(completeFrame()?.pendingWorkflows, 1, 'only wf_running is still in flight');
});

test('B-1401: pendingWorkflows is 0 once every workflow has reported back', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '50';
  scriptedMessages = [
    workflowToolUse('wf_a'), workflowStarted('w1', 'wf_a'), toolResult('wf_a'),
    resultMsg,
    notificationText('w1', 'wf_a'),
    systemInit, assistantText('done'), resultMsg,
  ];
  const { run } = await startRun();
  releaseMessageStream();
  await run;
  assert.equal(completeFrame()?.pendingWorkflows, 0);
});

// ── T-1933 review round 2 ────────────────────────────────────────────────────

/** Runs one held background agent `t1` (tool call tu_1), then `later`; true if still held. */
async function heldAfter(later: SdkMessage[], extraFirst: SdkMessage[] = []): Promise<boolean> {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '600000';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '100';
  scriptedMessages = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }),
    ...extraFirst,
    resultMsg,
  ];
  preparePhases([later]);
  const { run } = await startRun();
  phaseReleases[0]();
  const held = !(await promptClosedWithin(600));
  releaseMessageStream();
  await run;
  return held;
}

test('B-1400: a <task-notification> typed as ordinary user text settles nothing', async () => {
  const typed = { ...notificationText('t1'), origin: undefined };
  assert.equal(await heldAfter([typed, resultMsg], [levelSignal(['t1']), taskStarted('t1')]), true);
});

test('B-1400: a peer delivery (task-notification subkind) settles nothing', async () => {
  const peer = { ...notificationText('t1'), origin: { kind: 'task-notification', subkind: 'peer-send-message' } };
  assert.equal(await heldAfter([peer, resultMsg], [levelSignal(['t1']), taskStarted('t1')]), true);
});

test('B-1400: a notification settles by its task id, not another task sharing its tool call', async () => {
  const other = { ...taskStarted('t2'), tool_use_id: 'tu_1' };
  assert.equal(await heldAfter([taskNotification('t2'), resultMsg], [taskStarted('t1'), other]), true,
    't1 stays pending although the t2 notification names tu_1');
});

test('B-1400: a task still in the background_tasks_changed level is not settled', async () => {
  assert.equal(await heldAfter([levelSignal(['t1']), resultMsg], [levelSignal(['t1']), taskStarted('t1')]), true);
});

test('B-1400: a foreground task absent from the level is not settled', async () => {
  assert.equal(await heldAfter([levelSignal([]), resultMsg], [taskStarted('t1', false)]), true);
});

test('B-1401: complete names the unresolved Workflow calls in pendingWorkflowIds', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '50';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '50';
  process.env.CLAUDE_SDK_WORKFLOW_EXIT_POLL_MS = '600000';
  scriptedMessages = [
    workflowToolUse('wf_ok'), workflowStarted('w1', 'wf_ok'), toolResult('wf_ok'),
    workflowToolUse('wf_running'), workflowStarted('w2', 'wf_running'), toolResult('wf_running'),
    taskNotification('w1'),
    resultMsg,
  ];
  const { run } = await startRun({ sessionId: SID });
  releaseMessageStream();
  await run;
  assert.deepEqual(completeFrame()?.pendingWorkflowIds, ['wf_running']);
  assert.equal(completeFrame()?.pendingWorkflows, 1);

  // A later run of the same session receives the workflow's notification.
  sentPayloads = [];
  resetQueryHarness();
  scriptedMessages = [notificationText('w2', 'wf_running'), systemInit, assistantText('ok'), resultMsg];
  const second = await startRun({ sessionId: SID });
  releaseMessageStream();
  await second.run;
  const settled = sentPayloads.filter(p => p.kind === 'workflow_settled');
  assert.equal(settled.length, 1, 'announced exactly once');
  assert.equal(settled[0].toolUseId, 'wf_running');
  assert.equal(settled[0].sessionId, SID);
  assert.equal(settled[0].provider, 'claude');
  assert.equal(settled[0].reason, 'notified');
  assert.deepEqual(completeFrame()?.pendingWorkflowIds, []);
});

test('B-1401: a workflow whose CLI process exited is settled after complete', async () => {
  process.env.CLAUDE_SDK_WORKFLOW_EXIT_POLL_MS = '20';
  const sent: Array<Record<string, unknown>> = [];
  const sid = 'wf-exit-session';
  liveness.registerWorkflowPid(sid, 2 ** 22 + 12345); // above pid_max: never alive
  sdk.announceUnresolvedWorkflows(sid, ['wf_x'], p => { sent.push(p as Record<string, unknown>); });
  await sleep(120);
  liveness.forgetWorkflowPid(sid);
  assert.deepEqual(sent.map(p => [p.kind, p.toolUseId, p.reason]), [['workflow_settled', 'wf_x', 'process_exited']]);
});

test('B-1401: an unknown CLI pid settles nothing (liveness unproven)', async () => {
  process.env.CLAUDE_SDK_WORKFLOW_EXIT_POLL_MS = '20';
  const sent: unknown[] = [];
  const sid = 'wf-unknown-session';
  sdk.announceUnresolvedWorkflows(sid, ['wf_y'], p => { sent.push(p); });
  await sleep(120);
  assert.equal(sent.length, 0);
  sdk.settleAnnouncedWorkflows(sid, ['wf_y'], 'notified');
  assert.equal(sent.length, 1, 'evidence still settles it');
});

test('B-1399: a CLI exit while the stop interrupt is in flight is a stop, not spawn_failed', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '600000';
  let answerInterrupt: () => void = () => {};
  interruptImpl = () => new Promise<void>(resolve => { answerInterrupt = resolve; });
  scriptedMessages = [assistantText('working')];
  const { run } = await startRun({ sessionId: SID });

  const abort = sdk.abortClaudeSDKSession(SID);
  await sleep(20);
  streamExitError = new Error('Claude Code process exited with code 1');
  releaseMessageStream();
  await run;
  answerInterrupt();
  await abort;
  assert.equal(sentPayloads.filter(p => p.kind === 'error').length, 0, 'no failure frame');
});

// ── B-1699: scheduled wake-ups (ScheduleWakeup / `/loop`, session-only CronCreate) ──
// The streams below are real SDK 0.3.310 / CLI 2.1.306 captures (redacted): the
// wake-up fires as `command_lifecycle started` + a new cycle with no user message.
const wakeCapture = JSON.parse(fs.readFileSync(
  new URL('./claude-sdk.control-stream.wakeup.fixture.json', import.meta.url), 'utf8',
)) as { scenarios: Record<string, Array<{ t: number; m: SdkMessage }>> };

/**
 * A captured scenario split at its first top-level result: the scheduling turn and
 * the wake-up turn. The scheduled time is moved to `wakeInMs` from now.
 */
function wakeScenario(name: string, wakeInMs: number, patch: Record<string, unknown> = {}, sid = SID) {
  const stream = wakeCapture.scenarios[name].map(({ m }) => {
    const message = { ...m, session_id: sid };
    const structured = message.tool_use_result as Record<string, unknown> | undefined;
    if (structured && typeof structured === 'object'
      && ('scheduledFor' in structured || 'nextFireAt' in structured)) {
      const key = 'scheduledFor' in structured ? 'scheduledFor' : 'nextFireAt';
      message.tool_use_result = { ...structured, [key]: Date.now() + wakeInMs, ...patch };
    }
    return message;
  });
  const firstResult = stream.findIndex(m => m.type === 'result');
  const fire = stream.find(m => m.type === 'command_lifecycle' && m.state === 'started');
  assert.ok(firstResult > 0 && fire, `${name}: the capture holds a result and a wake-up start`);
  return { scheduling: stream.slice(0, firstResult + 1), wake: stream.slice(firstResult + 1),
    commandUuid: fire.command_uuid as string };
}

test('B-1699: a scheduled wake-up holds the channel past the grace and its turn runs', async () => {
  const GRACE = 100;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '2000';
  const { scheduling, wake, commandUuid } = wakeScenario('scheduleWakeup', 300);
  scriptedMessages = scheduling;
  preparePhases([wake]);
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(6 * GRACE), false, 'the wake-up must find the channel open');
  assert.ok(logLines.some(l => l.startsWith(`[CONTROL-STREAM-HOLD] session=${SID} scheduled-wakeup-in-ms=`)));
  phaseReleases[0]();
  assert.equal(await promptClosedWithin(GRACE + 600), true, 'after the wake-up turn the grace applies');
  assert.equal(closeReason(), 'grace-expired');
  const notice = sentPayloads.find(p => p.kind === 'notice');
  assert.equal(notice?.noticeCode, 'scheduled_wakeup', 'the wake-up turn is marked, not shown as a user message');
  assert.equal(notice?.id, commandUuid, 'with the id the transcript gives its prompt row');
  assert.equal(sentPayloads.filter(p => p.kind === 'text' && p.role === 'user').length, 0);
  releaseMessageStream();
  await run;
});

test('B-1699: a wake-up that never fires releases the channel at its time plus the margin', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '200';
  scriptedMessages = wakeScenario('scheduleWakeup', 200).scheduling;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(250), false, 'held until the wake-up time');
  assert.equal(await promptClosedWithin(1000), true, 'released once time plus margin passed');
  assert.equal(closeReason(), 'scheduled-wakeup-expired');
  releaseMessageStream();
  await run;
});

test('B-1699: a wake-up beyond the idle cap is released at the cap', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '300';
  scriptedMessages = wakeScenario('scheduleWakeup', 3_600_000).scheduling;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(150), false, 'held past the grace');
  assert.equal(await promptClosedWithin(1000), true, 'but never past the cap');
  assert.equal(closeReason(), 'scheduled-wakeup-cap');
  releaseMessageStream();
  await run;
});

test('B-1699: a session-only CronCreate holds the channel until it fires', async () => {
  const GRACE = 100;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '2000';
  const { scheduling, wake } = wakeScenario('cronCreate', 300);
  scriptedMessages = scheduling;
  preparePhases([wake]);
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(6 * GRACE), false, 'the cron fire must find the channel open');
  phaseReleases[0]();
  assert.equal(await promptClosedWithin(GRACE + 600), true);
  assert.equal(sentPayloads.filter(p => p.kind === 'notice').length, 1, 'its turn is marked too');
  releaseMessageStream();
  await run;
});

test('B-1699: a durable CronCreate (not session-local) does not hold the channel', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '100';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '600000';
  scriptedMessages = wakeScenario('cronCreate', 600_000, { durable: true }).scheduling;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(600), true, 'nothing held beyond the ordinary close');
  assert.notEqual(closeReason(), 'scheduled-wakeup-expired');
  releaseMessageStream();
  await run;
});

test('B-1699: a failed ScheduleWakeup schedules nothing', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '600000';
  const failed = wakeScenario('scheduleWakeup', 600_000).scheduling.map((m) => {
    if (m.type !== 'user' || !m.tool_use_result) return m;
    const content = (m.message as { content: Array<Record<string, unknown>> }).content
      .map(block => ({ ...block, is_error: true, content: '<tool_use_error>refused</tool_use_error>' }));
    return { ...m, tool_use_result: 'Error: refused', message: { role: 'user', content } };
  });
  scriptedMessages = failed;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(300), true, 'an ordinary turn closes at once');
  assert.equal(closeReason(), 'result-immediate');
  releaseMessageStream();
  await run;
});

test('B-1699: a drain releases a run held only for a wake-up, and no new wake-up hold starts', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '600000';
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000).scheduling;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(200), false, 'held for the wake-up');
  assert.equal(sdk.releaseScheduledWakeupHoldsForDrain(), 1, 'the drain finds the held run');
  assert.equal(await promptClosedWithin(500), true, 'and its input closes so the CLI can exit');
  assert.equal(closeReason(), 'drain-scheduled-wakeup');
  releaseMessageStream();
  await run;

  resetQueryHarness();
  logLines = [];
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000).scheduling;
  const second = await startRun();
  assert.equal(await promptClosedWithin(500), true, 'once draining, a wake-up holds nothing');
  assert.equal(closeReason(), 'drain-scheduled-wakeup');
  releaseMessageStream();
  await second.run;
});

/** The `scheduled_wakeup_closed` notices the run sent, as their reasons. */
const wakeClosedReasons = () => sentPayloads.filter(p => p.kind === 'notice'
  && p.noticeCode === 'scheduled_wakeup_closed').map(p => p.noticeReason);

test('B-1699 M1: a finished task keeps its longer continuation wait over a sooner wake-up', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '1200';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '100';
  const { scheduling } = wakeScenario('scheduleWakeup', 100);
  const result = scheduling.at(-1) as SdkMessage;
  scriptedMessages = [...scheduling.slice(0, -1), taskStarted('t1'), result];
  preparePhases([[taskNotification('t1')]]);
  const { run } = await startRun();
  phaseReleases[0]();

  assert.equal(await promptClosedWithin(700), false, 'the wake-up time passed, the continuation wait did not');
  assert.equal(await promptClosedWithin(2000), true);
  assert.equal(closeReason(), 'continuation-wait-expired', 'the longer hold of the run decided');
  releaseMessageStream();
  await run;
});

test('B-1699 M1: a result that does not answer the turn keeps its wait over a sooner wake-up', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '1200';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '100';
  const { scheduling } = wakeScenario('scheduleWakeup', 100);
  const foreign = { ...(scheduling.at(-1) as SdkMessage), origin: { kind: 'task-notification' } };
  scriptedMessages = [...scheduling.slice(0, -1), foreign];
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(700), false, 'held past the wake-up time by the turn wait');
  assert.equal(await promptClosedWithin(2000), true);
  assert.equal(closeReason(), 'turn-result-wait-expired');
  releaseMessageStream();
  await run;
});

test('B-1699 M1: with a pending task the wake-up is not the only reason, so a drain leaves it', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '1200';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '100';
  const { scheduling } = wakeScenario('scheduleWakeup', 100);
  scriptedMessages = [...scheduling.slice(0, -1), taskStarted('t1'), scheduling.at(-1) as SdkMessage];
  const { run } = await startRun();

  assert.equal(sdk.releaseScheduledWakeupHoldsForDrain(), 0, 'not a wake-up-only hold');
  assert.equal(await promptClosedWithin(700), false, 'the pending task still holds the channel');
  assert.equal(await promptClosedWithin(2000), true);
  assert.equal(closeReason(), 'background-idle-cap');
  releaseMessageStream();
  await run;
});

test('B-1699 C2: the total cap from the first schedule ends the hold and says why', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_TOTAL_MAX_MS = '300';
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000).scheduling;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(150), false);
  assert.equal(await promptClosedWithin(1000), true);
  assert.equal(closeReason(), 'scheduled-wakeup-total-cap');
  assert.deepEqual(wakeClosedReasons(), ['total_cap']);
  releaseMessageStream();
  await run;
});

test('B-1699 C2: the kill switch holds nothing and says so', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '600000';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_HOLD = '0';
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000).scheduling;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(300), true, 'closed at once, not after the grace');
  assert.equal(closeReason(), 'scheduled-wakeup-disabled');
  assert.deepEqual(wakeClosedReasons(), ['disabled']);
  releaseMessageStream();
  await run;
});

test('B-1699 C2: a hold whose session has no viewer is released after the listener grace', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_LISTENER_GRACE_MS = '150';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_LISTENER_POLL_MS = '40';
  // Its own session id: earlier runs leave open mirrors registered under SID.
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000, {}, 'wake-no-listener-session').scheduling;
  const { run } = await startRun({}, makeWs({ ws: { readyState: 3 } }));

  assert.equal(await promptClosedWithin(1500), true);
  assert.equal(closeReason(), 'scheduled-wakeup-listeners-gone');
  assert.deepEqual(wakeClosedReasons(), ['listeners_gone']);
  releaseMessageStream();
  await run;
});

test('B-1699 C2: a hold is not renewed when the owner usage is at or above 90%', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  usageSummary = { session: { utilization: 91 }, weeklyAllModels: { utilization: 40 } };
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000).scheduling;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(1000), true);
  assert.equal(closeReason(), 'scheduled-wakeup-quota');
  assert.deepEqual(wakeClosedReasons(), ['quota']);
  releaseMessageStream();
  await run;
});

test('B-1699 M3: a recurring session-only cron holds until CronDelete', async () => {
  const GRACE = 100;
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = String(GRACE);
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '50';
  scriptedMessages = wakeScenario('cronCreate', 50, { recurring: true }).scheduling;
  const del = { type: 'assistant', session_id: SID, parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_del', name: 'CronDelete',
      input: { id: '<cron-id>' } }] } };
  const deleted = { type: 'user', session_id: SID, parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_del', content: 'Cancelled.' }] } };
  preparePhases([[systemInit, del, deleted, resultMsg]]);
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(600), false, 'no end is known for a recurring task');
  phaseReleases[0]();
  assert.equal(await promptClosedWithin(GRACE + 600), true, 'CronDelete ends the hold');
  assert.equal(closeReason(), 'grace-expired');
  releaseMessageStream();
  await run;
});

test('B-1699 M2: a new message to a wake-up-only held session starts a fresh run, never session_busy', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000).scheduling;
  const first = await startRun({ sessionId: SID });
  assert.equal(await promptClosedWithin(200), false, 'held for the wake-up');

  const second = sdk.queryClaudeSDK('a new message', { cwd: process.cwd(), sessionId: SID }, makeWs());
  assert.equal(await promptClosedWithin(1000), true, 'the hold yields to the new message');
  assert.equal(closeReason(), 'superseded-by-user-turn');
  releaseMessageStream();
  await first.run;
  resetQueryHarness();
  scriptedMessages = [resultMsg];
  await queryStarted;
  assert.equal(sentPayloads.filter(p => p.code === 'session_busy').length, 0, 'never refused as busy');
  assert.deepEqual(wakeClosedReasons(), [], 'yielding to the user is not announced as a stop');
  releaseScriptedMessages();
  releaseMessageStream();
  await second;
});

test('B-1699 M6: the live wake-up notice and the history row share one id', async () => {
  const { ClaudeSessionsProvider } = await import('./modules/providers/list/claude/claude-sessions.provider.js');
  const row = (wakeCapture as unknown as { transcriptWakeRow: Record<string, unknown> }).transcriptWakeRow;
  const [history] = new ClaudeSessionsProvider().normalizeMessage(row as never, SID);
  const { commandUuid } = wakeScenario('scheduleWakeup', 0);
  assert.equal(history.kind, 'notice');
  assert.equal(history.id, commandUuid, 'history id = command_uuid = the live notice id (asserted above)');
});

test('B-1699 H1: while draining, a far wake-up never extends the run\'s own continuation wait', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS = '600';
  process.env.CLAUDE_SDK_SCHEDULED_WAKEUP_MARGIN_MS = '600000';
  assert.equal(sdk.releaseScheduledWakeupHoldsForDrain(), 0, 'the drain starts with nothing held');
  const { scheduling } = wakeScenario('scheduleWakeup', 600_000);
  scriptedMessages = [...scheduling.slice(0, -1), taskStarted('t1'), scheduling.at(-1) as SdkMessage];
  preparePhases([[taskNotification('t1')]]);
  const t0 = Date.now();
  const { run } = await startRun();
  phaseReleases[0]();

  assert.equal(await promptClosedWithin(2000), true, 'closed at the continuation wait, not the idle cap');
  assert.equal(closeReason(), 'continuation-wait-expired');
  assert.ok(Date.now() - t0 < 2000, `closed after ${Date.now() - t0}ms`);
  releaseMessageStream();
  await run;
});

// ── ADR-173 rev.3 P1: one run per session (foreign-run gate, launch reservation) ──
// Always on, no flag. A sender who is not the active run's owner is refused
// session_busy with the run's phase, BEFORE any hold is yielded, so a member can
// never end another member's hold; the run owner's own path is unchanged.
const runs = sdk as unknown as {
  addSession: (...args: unknown[]) => boolean;
  removeSession: (sessionId: string, token?: unknown) => boolean;
  getSession: (sessionId: string) => { runToken?: unknown } | undefined;
};

/** A second member's socket with its own frame log. */
function memberWs(userId = 2) {
  const frames: Array<Record<string, unknown>> = [];
  return { frames, ws: { send: (p: Record<string, unknown>) => { frames.push(p); }, userId, ws: { readyState: 1 } } };
}

async function foreignBusy(sessionId = SID, userId = 2) {
  const member = memberWs(userId);
  const queried = lastQueryArg;
  await sdk.queryClaudeSDK('my turn', { cwd: process.cwd(), sessionId, clientMsgId: 'cmid-member' }, member.ws);
  assert.equal(lastQueryArg, queried, 'the refused sender never reached query()');
  const busy = member.frames.filter(p => p.code === 'session_busy');
  assert.equal(busy.length, 1, `refused once: ${JSON.stringify(member.frames)}`);
  assert.equal(busy[0].clientMsgId, 'cmid-member');
  return busy[0];
}

test('ADR-173 H3: a member sending during another member\'s wake-up hold is refused; the hold stays', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000).scheduling;
  const { run } = await startRun({ sessionId: SID });
  assert.equal(await promptClosedWithin(200), false, 'held for the wake-up');

  const busy = await foreignBusy();
  assert.deepEqual({ busyBy: busy.busyBy, phase: busy.phase, stuck: busy.stuck, canStop: busy.canStop },
    { busyBy: 1, phase: 'scheduled_wake', stuck: false, canStop: false });
  assert.equal(await promptClosedWithin(300), false, 'the owner\'s wake-up hold was not ended');
  assert.equal(closeReason(), null);
  releaseMessageStream();
  await run;
});

test('ADR-173: a member is refused with phase running while a tool call is in flight, never stuck', async () => {
  process.env.CLAUDE_RUN_STUCK_AFTER_MS = '1';
  scriptedMessages = [systemInit, assistantToolUse('Bash', { command: 'sleep 999' })];
  const { run } = await startRun({ sessionId: SID });
  await sleep(20);
  const busy = await foreignBusy();
  assert.deepEqual({ phase: busy.phase, stuck: busy.stuck, canStop: busy.canStop },
    { phase: 'running', stuck: false, canStop: false });
  releaseMessageStream();
  await run;
});

test('ADR-173: a running turn silent past the threshold with nothing in flight is stuck', async () => {
  process.env.CLAUDE_RUN_STUCK_AFTER_MS = '1';
  scriptedMessages = [systemInit, assistantText('thinking out loud')];
  const { run } = await startRun({ sessionId: SID });
  await sleep(20);
  // P5: canStop answers for the refused sender — a shared writer may stop a stuck turn.
  configureClaudeSharedTurnAuthority({ isSharedWriter: (_sid: string, uid: unknown) => uid === 2 });
  try {
    const busy = await foreignBusy();
    assert.deepEqual({ busyBy: busy.busyBy, phase: busy.phase, stuck: busy.stuck, canStop: busy.canStop },
      { busyBy: 1, phase: 'running', stuck: true, canStop: true });
    const outsider = await foreignBusy(SID, 7);
    assert.equal(outsider.canStop, false, 'a sender who is not a shared writer cannot stop it');
  } finally {
    configureClaudeSharedTurnAuthority({ isSharedWriter: () => false });
  }
  releaseMessageStream();
  await run;
});

test('ADR-173: a run held after its result for a background task is post_result', async () => {
  scriptedMessages = [systemInit, taskStarted('t1'), launchedToolResult, resultMsg];
  const { run } = await startRun({ sessionId: SID });
  const busy = await foreignBusy();
  assert.equal(busy.phase, 'post_result');
  assert.equal(busy.stuck, false);
  releaseMessageStream();
  await run;
});

test('ADR-173 H4: two simultaneous sends on one session start one run; the loser sees launching', async () => {
  scriptedMessages = [resultMsg];
  const ownerRun = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd(), sessionId: SID }, makeWs());
  const busy = await foreignBusy();
  assert.deepEqual({ busyBy: busy.busyBy, phase: busy.phase, canStop: busy.canStop },
    { busyBy: 1, phase: 'launching', canStop: false });
  const self = memberWs(1);
  await sdk.queryClaudeSDK('again', { cwd: process.cwd(), sessionId: SID }, self.ws);
  assert.equal(self.frames.filter(p => p.code === 'session_busy' && p.phase === 'launching').length, 1,
    'a second launch by the same user is refused too');
  await queryStarted;
  releaseScriptedMessages();
  releaseMessageStream();
  await ownerRun;
  assert.ok(lastQueryArg, 'the first launcher ran');
});

test('ADR-173: the run owner\'s own send is not refused by the foreign gate', async () => {
  // Its own id: earlier tests leave live mirrors on SID, which B-SEC-DUP-RUN counts.
  const sid = 'adr173-owner-session-0001';
  scriptedMessages = [{ ...systemInit, session_id: sid }, { ...assistantText('working'), session_id: sid }];
  const { run } = await startRun({ sessionId: sid });
  const owner = memberWs(1);
  const second = sdk.queryClaudeSDK('more', { cwd: process.cwd(), sessionId: sid }, owner.ws);
  await sleep(100);
  const busy = owner.frames.filter(p => p.code === 'session_busy');
  assert.equal(busy.length, 0, 'a listener-less owner run is taken over as before (B-SEC-DUP-RUN)');
  releaseMessageStream();
  await run;
  await second;
});

test('ADR-173 qa condition 2: addSession refuses a second registration of a different run', () => {
  const sid = 'adr173-register-0001';
  const first = Symbol('first');
  const liveOwner = { userId: 1, isPrimarySocketAlive: () => true };
  assert.equal(runs.addSession(sid, {}, [], null, liveOwner, null, null, first), true);
  assert.equal(runs.addSession(sid, {}, [], null, { userId: 2 }, null, null, Symbol('foreign')), false,
    'another member never replaces an active run');
  assert.equal(runs.addSession(sid, {}, [], null, { userId: 1 }, null, null, Symbol('second')), false,
    'nor does a second live run of the owner');
  assert.equal(runs.getSession(sid)?.runToken, first);
  assert.equal(runs.addSession(sid, {}, [], null, liveOwner, null, null, first), true,
    'the same run re-registers (eager id, then the reported id)');
  runs.removeSession(sid, first);

  const ghost = Symbol('ghost');
  assert.equal(runs.addSession(sid, {}, [], null, { userId: 1 }, null, null, ghost), true);
  const takeover = Symbol('takeover');
  assert.equal(runs.addSession(sid, {}, [], null, { userId: 1 }, null, null, takeover), true,
    'the owner still takes over its own listener-less ghost (unchanged)');
  assert.equal(runs.addSession(sid, {}, [], null, { userId: 2 }, null, null, Symbol('foreign')), false,
    'a foreign registration is refused even over a ghost');
  runs.removeSession(sid, takeover);
});

test('ADR-173 M-a: a run refused at registration is aborted, not left running', async () => {
  const sid = 'adr173-refused-abort-0001';
  const foreign = Symbol('foreign');
  assert.equal(runs.addSession(sid, {}, [], null, { userId: 2, isPrimarySocketAlive: () => true },
    null, null, foreign), true);
  try {
    // A new launch (no reservation) whose CLI reports the foreign run's session id.
    scriptedMessages = [{ ...systemInit, session_id: sid }];
    const ws = makeWs();
    const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd() }, ws);
    await queryStarted;
    await firstPrompt;
    releaseScriptedMessages();
    await sleep(100);
    const signal = (lastQueryArg?.options?.abortController as AbortController | undefined)?.signal;
    // Read while the CLI stream is still open: the abort must not wait for the stream to end.
    const abortedWhileOpen = signal?.aborted;
    releaseMessageStream();
    await run;
    assert.equal(abortedWhileOpen, true, 'the refused run\'s CLI is aborted at once');
    assert.ok(sentPayloads.some(p => p.code === 'session_busy'), 'the refusal is sent');
    assert.equal(runs.getSession(sid)?.runToken, foreign, 'the foreign run is untouched');
  } finally {
    runs.removeSession(sid, foreign);
  }
});

test('ADR-173 M-b: a silent run with an open tool call whose CLI died is stuck', async () => {
  process.env.CLAUDE_RUN_STUCK_AFTER_MS = '1';
  scriptedMessages = [systemInit, assistantToolUse('Bash', { command: 'sleep 999' })];
  const { run } = await startRun({ sessionId: SID });
  await sleep(20);
  assert.equal((await foreignBusy()).stuck, false, 'liveness unknown: an open tool call is not stuck');
  // A pid that cannot exist (> pid_max): recorded for the session, then gone.
  liveness.registerWorkflowPid(SID, 2 ** 30);
  try {
    assert.equal((await foreignBusy()).stuck, true, 'the dead CLI can no longer answer its tool call');
  } finally {
    liveness.forgetWorkflowPid(SID);
  }
  releaseMessageStream();
  await run;
});

/** A launch on `sid` held before its CLI is spawned: it stays 'launching' until `release()`. */
async function hungLaunch(sid: string) {
  resetQueryHarness();
  let release: () => void = () => {};
  profileGate = new Promise<void>((resolve) => { release = resolve; });
  scriptedMessages = [{ ...systemInit, session_id: sid }];
  const ws = makeWs();
  const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd(), sessionId: sid }, ws);
  await sleep(50);
  return { run, release: () => { profileGate = null; release(); } };
}

/** A fresh launch on `sid` (member 1, the only user in this schema) that is not refused as busy. */
async function launchesFree(sid: string) {
  const member = memberWs(1);
  resetQueryHarness();
  scriptedMessages = [{ ...resultMsg, session_id: sid }];
  const next = sdk.queryClaudeSDK('mine now', { cwd: process.cwd(), sessionId: sid }, member.ws);
  await queryStarted;
  assert.equal(member.frames.some(p => p.code === 'session_busy'), false, 'the session is free again');
  releaseScriptedMessages();
  releaseMessageStream();
  await next;
}

test('ADR-173 qa r2 #1: a hung launch is freed by a privileged stop and never spawns later', async () => {
  const sid = 'adr173-hung-launch-0001';
  const { run, release } = await hungLaunch(sid);
  try {
    const outsider = await foreignBusy(sid, 2);
    assert.deepEqual([outsider.phase, outsider.canStop], ['launching', false], 'a plain member cannot stop it');
    configureClaudeSharedTurnAuthority({ isStopPrivileged: (_s: string, uid: unknown) => uid === 9 });
    try {
      assert.equal((await foreignBusy(sid, 9)).canStop, true, 'the project owner / admin can stop a launch');
      const stopSdk = sdk as unknown as { authorizeClaudeTurnStop: (s: string, u: unknown) => { allowed: boolean } };
      assert.equal(stopSdk.authorizeClaudeTurnStop(sid, 2).allowed, false, 'a plain member is refused');
      assert.equal(stopSdk.authorizeClaudeTurnStop(sid, 9).allowed, true);
    } finally {
      configureClaudeSharedTurnAuthority({ isStopPrivileged: () => false });
    }
    const stopped = await sdk.abortClaudeSDKSession(sid);
    assert.equal(stopped.aborted, true, 'the stop reaches a session that has no registered run yet');
  } finally {
    release();
  }
  await run;
  assert.equal(lastQueryArg, null, 'the cancelled launch never spawned a CLI');
  assert.equal(runs.getSession(sid), undefined, 'and never registered');
  await launchesFree(sid);
});

test('T-2093 review item 3: a late stop for turn A never cancels turn B\'s pending launch', async () => {
  const sid = 'adr173-hung-launch-0003';
  resetQueryHarness();
  let release: () => void = () => {};
  profileGate = new Promise<void>((resolve) => { release = resolve; });
  scriptedMessages = [{ ...systemInit, session_id: sid }];
  const run = sdk.queryClaudeSDK(PROMPT, { cwd: process.cwd(), sessionId: sid, clientMsgId: 'turn-b' }, makeWs());
  await sleep(50);
  const keyed = sdk.abortClaudeSDKSession as unknown as (
    s: string, ws: unknown, key: string | null,
  ) => Promise<{ aborted: boolean; staleTarget?: boolean }>;
  try {
    const late = await keyed(sid, null, 'turn-a');
    assert.deepEqual([late.aborted, late.staleTarget], [false, true], 'the stop names another turn');
    const own = await keyed(sid, null, 'turn-b');
    assert.equal(own.aborted, true, 'the launch\'s own key still stops it before it registers');
  } finally {
    profileGate = null;
    release();
  }
  await run;
  assert.equal(lastQueryArg, null, 'the cancelled launch never spawned a CLI');
  await launchesFree(sid);
});

test('ADR-173 qa r2 #1: the valve aborts an overdue launch and frees it; it never spawns', async () => {
  process.env.CLAUDE_LAUNCH_RESERVATION_MAX_MS = '50';
  const sid = 'adr173-hung-launch-0002';
  try {
    const { run, release } = await hungLaunch(sid);
    await sleep(150);
    release();
    await run;
    assert.equal(lastQueryArg, null, 'a revoked launch never spawns: no second CLI beside the next run');
    assert.equal(runs.getSession(sid), undefined);
    await launchesFree(sid);
  } finally {
    delete process.env.CLAUDE_LAUNCH_RESERVATION_MAX_MS;
  }
});

// ── ADR-248, owner decision 2026-12-09: a scheduled wake-up is dropped when the grant
// bearer expires, and the member is told so (they can send the request again).
const GRANT_LEAD_MS = 10 * 60_000;
const grantCredential = (expiresInMs: number) => ({ principalId: 2, grantedBy: 2, unit: 'claude', ownOnly: false,
  grantBearer: { source: 'oauth', expiresAt: Date.now() + GRANT_LEAD_MS + expiresInMs } });

// B-2004: the expiry timer is armed from an absolute expiresAt, so under host load
// startRun() can outlast the 400 ms window. The hold is judged by when the run logged
// its close (synchronous with the release) against the expiry instant, not by a fixed
// window after startRun(). 5 ms covers Date.now() rounding between arming and firing.
const EXPIRY_CLOCK_SLACK_MS = 5;

test('ADR-248: a wake-up hold ended by the grant expiry closes with a member notice', async () => {
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '50';
  profileCredential = grantCredential(400);
  const expiryInstant = (profileCredential.grantBearer as { expiresAt: number }).expiresAt - GRANT_LEAD_MS;
  scriptedMessages = wakeScenario('scheduleWakeup', 600_000).scheduling;
  const { run } = await startRun();

  assert.equal(await promptClosedWithin(Math.max(0, expiryInstant - Date.now()) + 1500), true,
    'released at T-10 min of the grant bearer');
  assert.ok(closeLoggedAt! >= expiryInstant - EXPIRY_CLOCK_SLACK_MS,
    `held for the wake-up until the expiry (closed ${expiryInstant - closeLoggedAt!} ms early)`);
  assert.equal(closeReason(), 'scheduled-wakeup-credential-expiring');
  assert.deepEqual(wakeClosedReasons(), ['grant_expired']);
  releaseMessageStream();
  await run;
});
