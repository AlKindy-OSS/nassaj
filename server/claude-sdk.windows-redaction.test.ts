/**
 * T-2255 (ADR-276 D7), in the owner's terms: on Windows every Claude chat and /btw question runs with the
 * callbacks that hide secrets from the model, or it does not run. On Linux nothing changes.
 *
 * Drives the production `queryClaudeSDK` and `spawnClaudeSideQuery` on a simulated Windows. Only the Agent
 * SDK and the engine profile are stand-ins; the bundle, the hook, the host set and the database are real.
 */
// FIRST import: HOME becomes a sandbox before anything reads it.
import { SANDBOX_HOME } from './shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { beforeEach, describe, it, mock } from 'node:test';

type Payload = Record<string, unknown>;
type Message = Payload & { type: string };
type HookGroup = { matcher?: string; hooks: Array<(input: Payload) => Promise<unknown>> };
type ClaudeProcess = { stdin: { end: () => void }; on: (event: 'exit', listener: (code: number | null) => void) => void };
type Options = Payload & { spawnClaudeCodeProcess?: (spec: Payload) => ClaudeProcess; sessionId?: string; resume?: string; hooks?: Record<string, HookGroup[]> };

/** What happened to the stand-in Claude, in order. */
let events: string[] = [];
let started: Options[] = [];
/** The messages of the next run after its `init`; `stay` keeps it open until its input ends. */
let script: Array<(sid: string) => Message> = [];
let callsPromptHook = true;
let rejectsHooks = false;

const reply = (sid: string): Message => ({ type: 'assistant', session_id: sid, parent_tool_use_id: null,
  message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'the answer' }] } });
const result = (sid: string): Message => ({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'the answer', session_id: sid });

/** The process the server started for this run; it says so when its input closes, and then leaves. */
const PROGRAM = "process.stdin.resume().on('end', () => { require('fs').writeFileSync(process.argv[1], ''); process.exit(0); }); setInterval(() => {}, 1000);";
const inputClosed = path.join(SANDBOX_HOME, 'input-closed');

/** A stand-in for Claude and the SDK: it asks the prompt hook, plays `script`, and closes when its input ends. */
async function* run(prompt: AsyncIterable<unknown> | string, options: Options) {
  const sid = options.sessionId ?? options.resume ?? 'fork';
  const child = options.spawnClaudeCodeProcess?.({ command: process.execPath, args: ['-e', PROGRAM, inputClosed], env: process.env, cwd: SANDBOX_HOME });
  const gone = child && new Promise<void>((resolve) => { child.on('exit', () => resolve()); });
  // The SDK closes the process's input whenever a run is over, whatever the reason.
  try {
    yield* conversation(prompt, options, sid);
  } finally {
    child?.stdin.end();
    await gone;
    if (child) events.push(fs.existsSync(inputClosed) ? 'left by itself' : 'killed');
    fs.rmSync(inputClosed, { force: true });
  }
}

async function* conversation(prompt: AsyncIterable<unknown> | string, options: Options, sid: string) {
  const input = typeof prompt === 'string' ? null : prompt[Symbol.asyncIterator]();
  await input?.next();
  const groups = callsPromptHook ? options.hooks?.UserPromptSubmit ?? [] : [];
  for (const { hooks } of groups) for (const hook of hooks) await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hello', session_id: sid });
  yield { type: 'system', subtype: 'init', session_id: sid };
  for (const message of script) yield message(sid);
  if (input) while (!(await input.next()).done) { /* further turns are not part of these runs */ }
  events.push('input ended');
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: ({ prompt, options }: { prompt: AsyncIterable<unknown> | string; options: Options }) => {
      const messages = typeof options?.canUseTool === 'function' ? run(prompt, options) : null;
      if (messages) {
        started.push({ ...options });
        if (rejectsHooks && options.hooks) throw new Error('unknown hook shape');
      }
      return {
        async *[Symbol.asyncIterator]() { if (messages) yield* messages; },
        interrupt: async () => {},
        close: () => { if (messages) events.push('closed'); },
        supportedCommands: async () => [],
        supportedModels: async () => [],
      };
    },
    createSdkMcpServer: () => ({}),
    tool: () => ({}),
  },
});
mock.module('./services/isolation/resolve-claude-run-profile.js', {
  namedExports: {
    resolveClaudeRunProfileOrThrow: async ({ baseEnv = process.env } = {}) => ({
      env: { ...baseEnv }, effectiveEngine: null, engineHosts: null, pin: {}, credential: null,
    }),
  },
});

/** The installed Claude, as far as the version check sees it. */
const claudeFile = path.join(SANDBOX_HOME, 'claude.exe');
const installClaude = (version: string) => fs.writeFileSync(claudeFile, `#!/bin/sh\necho '${version} (Claude Code)'\n`, { mode: 0o755 });
process.env.CLAUDE_CLI_PATH = claudeFile;
process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '300';
const { execFile } = childProcess;
mock.method(childProcess, 'execFile', (file: string, args: string[], options: Payload, done: (error: Error | null) => void) => {
  if (!file.endsWith('taskkill.exe')) return execFile(file, args, options, done);
  process.kill(Number(args[1]), 'SIGKILL');
  return done(null);
});
syncBuiltinESMExports();

const { getConnection, initializeDatabase, userDb } = await import('@/modules/database/index.js');
await initializeDatabase();
if (!userDb.getUserById(1)) userDb.createUser('member-1', 'hash', 'user');
const { getKnownValueService, startModelRedactionBundle } = await import('./services/model-redaction/known-value-runtime.js');
startModelRedactionBundle();
getKnownValueService().refresh('test');
const { onSimulatedWindows } = await import('./platform/__tests__/simulated-windows.js');
const { queryClaudeSDK, spawnClaudeSideQuery } = (await import('./claude-sdk.js')) as unknown as {
  queryClaudeSDK: (command: string, options: Payload, ws: unknown) => Promise<unknown>;
  spawnClaudeSideQuery: (params: Payload, callbacks: {
    onError: (code: string, message: string, extra?: { reason?: string }) => void; onComplete: (answer: string) => void;
  }) => Promise<void>;
};
const cwd = path.join(SANDBOX_HOME, 'project');
fs.mkdirSync(cwd);

async function chat({ failAt }: { failAt?: string } = {}) {
  const frames: Payload[] = [];
  const send = (frame: Payload) => {
    frames.push(frame);
    if (failAt && frame.kind !== 'error' && JSON.stringify(frame).includes(failAt)) throw new Error('the socket broke');
  };
  await queryClaudeSDK('hello', { cwd }, { userId: 1, ws: { readyState: 1 }, send });
  return { error: frames.find((frame) => frame.kind === 'error'), answered: frames.some((frame) => JSON.stringify(frame).includes('the answer')) };
}

async function sideQuestion() {
  let outcome = '';
  await spawnClaudeSideQuery({ sessionId: 'live-1', question: 'why?', userId: 1, cwd }, {
    onError: (code, _message, extra) => { outcome = extra?.reason ? `${code}:${extra.reason}` : code; }, onComplete: (answer) => { outcome = answer; },
  });
  return outcome;
}

/** The hook groups that check a shell result; only the callbacks of Windows name PowerShell. */
const checks = (options: Options) => Object.entries(options.hooks ?? {})
  .filter(([, groups]) => groups.some(({ matcher }) => matcher?.includes('PowerShell'))).map(([event]) => event);

beforeEach(() => {
  [events, started, script, callsPromptHook, rejectsHooks] = [[], [], [reply, result], true, false];
  getConnection().prepare("DELETE FROM app_config WHERE key LIKE 'model_redaction.%'").run();
  installClaude('2.1.355');
});

describe('T-2255: Claude on Windows', () => {
  it('a chat and a /btw question run with the callbacks and are answered', async () => {
    const { error, answered } = await onSimulatedWindows(() => chat());
    assert.deepEqual([error, answered], [undefined, true]);
    assert.equal(await onSimulatedWindows(sideQuestion), 'the answer');
    assert.deepEqual(started.map(checks), [['PreToolUse', 'PostToolUse'], ['PreToolUse', 'PostToolUse']]);
    assert.deepEqual(events, ['input ended', 'left by itself', 'killed'], 'an answered chat leaves by itself; a side question has no more to do');
  });

  it('an old Claude is not started; the member reads why', async () => {
    installClaude('2.1.294');
    const { error } = await onSimulatedWindows(() => chat());
    assert.deepEqual([error?.code, error?.reason], ['claude_redaction_unavailable', 'claude_outdated']);
    assert.equal(await onSimulatedWindows(sideQuestion), 'claude_redaction_unavailable:claude_outdated');
    assert.equal(started.length, 0);
  });

  it('a Claude that calls no callback is ended at its first reply, and the reply is not shown', async () => {
    callsPromptHook = false;
    const { error, answered } = await onSimulatedWindows(() => chat());
    assert.deepEqual([error?.code, error?.reason, answered], ['claude_redaction_unavailable', 'callbacks_not_run', false]);
    assert.equal(events[0], 'closed');
    events = [];
    assert.equal(await onSimulatedWindows(sideQuestion), 'claude_redaction_unavailable:callbacks_not_run');
    assert.deepEqual(events, ['closed', 'killed']);
  });

  it('a Claude that refuses the hooks is not started without them', async () => {
    rejectsHooks = true;
    const { error } = await onSimulatedWindows(() => chat());
    assert.ok(error);
    assert.deepEqual(started.map((options) => Boolean(options.hooks)), [true]);
  });

  it('work still running when the input must close: Claude is killed with its input open', async () => {
    script = [
      (sid) => ({ type: 'assistant', session_id: sid, message: { role: 'assistant', model: 'claude-x', content: [
        { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'x', run_in_background: true } }] } }),
      (sid) => ({ type: 'system', subtype: 'task_started', task_id: 'b1', tool_use_id: 'tu_1', description: 'x', is_backgrounded: true,
        task_type: 'local_bash', session_id: sid }),
      result,
    ];
    await onSimulatedWindows(() => chat());
    assert.deepEqual(events, ['input ended', 'killed']);
    events = [];
    await chat();
    assert.deepEqual(events, ['input ended'], 'on Linux the input closes as before');
    assert.deepEqual(started.map(({ spawnClaudeCodeProcess }) => Boolean(spawnClaudeCodeProcess)), [true, false]);
  });

  it('an error in the message loop kills Claude too', async () => {
    await onSimulatedWindows(() => chat({ failAt: 'the answer' }));
    assert.deepEqual(events, ['killed']);
  });
});

describe('T-2255: Claude on Linux', () => {
  it('gets no callback, no version check and no forced end', async () => {
    installClaude('1.0.0');
    callsPromptHook = false;
    const { error, answered } = await chat();
    assert.deepEqual([error, answered], [undefined, true]);
    assert.equal(await sideQuestion(), 'the answer');
    assert.deepEqual(started.map(checks), [[], []]);
    assert.ok(!('UserPromptSubmit' in (started[1].hooks ?? {})));
    assert.ok(!events.includes('closed'));
  });

  it('still tries once more without hooks when the SDK refuses them', async () => {
    rejectsHooks = true;
    assert.equal((await chat()).answered, true);
    assert.deepEqual(started.map((options) => Boolean(options.hooks)), [true, false]);
  });
});
