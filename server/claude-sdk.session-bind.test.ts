/**
 * claude-sdk.session-bind.test.ts — T-1910 S2 (B-1202, qa I2).
 *
 * A new Claude chat binds its permission decision to the session id the CLI will use BEFORE the
 * CLI is spawned, so no tool can run while the decision names no session; the CLI must then speak
 * for exactly that id. Drives the production `queryClaudeSDK`; only the SDK query is a stand-in.
 *
 * Runner: node:test with --experimental-test-module-mocks (npm run test:server).
 */

// T-1873: harness CLIs resolve to sandbox stubs, never the host's installs.
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock, beforeEach, afterEach } from 'node:test';

type Payload = Record<string, unknown>;
type SdkOptions = Record<string, unknown> & {
  sessionId?: string;
  resume?: string;
  env?: Record<string, string>;
  canUseTool?: (tool: string, input: unknown, context: unknown) => Promise<Record<string, unknown>>;
};

const chatQueries: SdkOptions[] = [];
/** The credential the mocked run profile says it built the env on (ADR-273). */
let profileCredential: object | null = null;
let speakAs: ((options: SdkOptions) => string) | null = null;
/** What the CLI says between its init and its result; `pulled` counts what the run read of it. */
let script: Payload[] = [];
let pulled = 0;
/** The error the CLI process ends with, after the script. */
let dies: string | null = null;

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: ({ options }: { options: SdkOptions }) => {
      const isChat = typeof options?.canUseTool === 'function';
      if (isChat) chatQueries.push(options);
      return {
        async *[Symbol.asyncIterator]() {
          if (!isChat) return;
          const sid = speakAs ? speakAs(options) : (options.sessionId ?? options.resume ?? '');
          yield { type: 'system', subtype: 'init', session_id: sid };
          for (const line of script) { pulled += 1; yield { ...line, session_id: sid }; }
          if (dies) throw new Error(dies);
          yield { type: 'result', subtype: 'success', is_error: script.length > 0, result: 'done', session_id: sid };
        },
        interrupt: async () => {},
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
      env: { ...baseEnv }, effectiveEngine: null, engineHosts: null, pin: {}, credential: profileCredential,
    }),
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
};

const DECISION_ID = '5d1c2b3a-0f9e-4d8c-b7a6-112233445566';
const RESUMED = '00001910-0000-4000-8000-000000000002';
let tmpConfigDir = '';
let tmpCwd = '';
let savedConfigDir: string | undefined;

function makeWs() {
  const sent: Payload[] = [];
  return { sent, send: (p: Payload) => { sent.push(p); }, userId: 1, ws: { readyState: 1 } };
}

/** Gateway-shaped handle: the gate opens only when bindSession "commits". */
function bindingPermission(trace: string[], options: { bindCommits?: boolean } = {}) {
  let bound: string | null = null;
  return {
    decisionId: DECISION_ID,
    get boundSessionId() { return bound; },
    bindSession: (sid: string) => {
      trace.push('bind');
      if (options.bindCommits !== false) bound = sid;
    },
    isSessionBound: () => bound !== null,
    consume: () => { trace.push('consume'); },
    markStarted: () => { trace.push('started'); },
    attachChildIdentity: () => { trace.push('child'); },
    settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
    notStarted: () => { trace.push('not-started'); },
  };
}

beforeEach(() => {
  chatQueries.length = 0;
  speakAs = null;
  script = [];
  pulled = 0;
  dies = null;
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 't1910-cfg-'));
  process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;
  tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 't1910-cwd-'));
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  for (const dir of [tmpConfigDir, tmpCwd]) fs.rmSync(dir, { recursive: true, force: true });
});

test('a new chat binds before consume/start and the CLI is launched on the bound session id', async () => {
  const trace: string[] = [];
  const permission = bindingPermission(trace);
  const ws = makeWs();
  await sdk.queryClaudeSDK('hello', { cwd: tmpCwd, permissionExecution: permission }, ws);

  assert.equal(chatQueries.length, 1);
  const options = chatQueries[0];
  assert.deepEqual(trace.slice(0, 3), ['bind', 'consume', 'started'], 'the bind CAS precedes the spawn');
  assert.match(options.sessionId ?? '', /^[0-9a-f-]{36}$/u);
  assert.equal(options.sessionId, permission.boundSessionId);
  assert.equal(options.resume, undefined);
  assert.equal(options.env?.CCUI_PROCESS_TAG, `pe-${DECISION_ID}`, 'durable run tag');
  const created = ws.sent.find((p) => p.kind === 'session_created');
  assert.equal(created?.sessionId, permission.boundSessionId);
  assert.equal(trace.at(-1), 'settle:succeeded');
});

test('a tool attempted while the decision names no session is refused', async () => {
  const trace: string[] = [];
  // A bind that never committed (simulates the ordering regressing): the gate must stay shut.
  await sdk.queryClaudeSDK('hello', {
    cwd: tmpCwd, permissionExecution: bindingPermission(trace, { bindCommits: false }),
  }, makeWs());
  const canUseTool = chatQueries[0]?.canUseTool;
  assert.ok(canUseTool);
  const verdict = await canUseTool('Bash', { command: 'true' }, { signal: new AbortController().signal });
  assert.equal(verdict.behavior, 'deny');
  assert.match(String(verdict.message), /bound to its session/u);
});

test('a CLI speaking for another session id stops the run and never reports it as created', async () => {
  const trace: string[] = [];
  speakAs = () => '99999999-9999-4999-8999-999999999999';
  const ws = makeWs();
  await sdk.queryClaudeSDK('hello', { cwd: tmpCwd, permissionExecution: bindingPermission(trace) }, ws);
  assert.equal(ws.sent.some((p) => p.kind === 'session_created'), false);
  assert.ok(ws.sent.some((p) => p.kind === 'error'));
  assert.equal(trace.at(-1), 'settle:reconciled_unknown', 'the bound session is fenced, not the user');
});

test('a new chat refuses a handle that cannot bind; a resume never binds', async () => {
  const trace: string[] = [];
  const { bindSession: _bind, isSessionBound: _bound, ...unbindable } = bindingPermission(trace);
  await assert.rejects(
    sdk.queryClaudeSDK('hello', { cwd: tmpCwd, permissionExecution: unbindable }, makeWs()),
    /PERMISSION_EXECUTION_HANDLE_INVALID/u,
  );
  assert.equal(chatQueries.length, 0, 'no CLI for an unbindable new chat');

  const resumeTrace: string[] = [];
  await sdk.queryClaudeSDK('hello', {
    sessionId: RESUMED, cwd: tmpCwd, permissionExecution: bindingPermission(resumeTrace),
  }, makeWs());
  assert.equal(resumeTrace.includes('bind'), false);
  assert.equal(chatQueries[0]?.sessionId, undefined);
  assert.equal(chatQueries[0]?.resume, RESUMED);
});

test('ADR-273 P3: a chat is pinned to the credential its env was built on, once, and only with the flag on', async () => {
  const { credentialRegistryDb } = await import('@/modules/database/index.js');
  const { ownCredentialHandle } = await import('@/services/isolation/credential-choice.js');
  const pins = (id: string) => ['claude', 'glm'].map((unit) => credentialRegistryDb.getPin(id, 1, unit));
  const newChat = async () => {
    const permission = bindingPermission([]);
    const noted: string[][] = [];
    await sdk.queryClaudeSDK('hello', { cwd: tmpCwd, permissionExecution: permission },
      { ...makeWs(), noteTurnCredential: (sid: string, report: { ranOnCredentialId: string }) => { noted.push([sid, report.ranOnCredentialId]); } });
    return { id: permission.boundSessionId as string, noted };
  };
  assert.deepEqual(pins((await newChat()).id), [null, null], 'flag off');
  process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  try {
    const official = await newChat();
    assert.deepEqual(pins(official.id), ['p1-claude', null]);
    assert.deepEqual(official.noted, [[official.id, 'p1-claude']], 'the final frame can name it');
    profileCredential = ownCredentialHandle(1, 'glm');
    assert.deepEqual(pins((await newChat()).id), [null, 'p1-glm'], 'a vendor-engine chat pins that vendor');
  } finally { delete process.env.NASSAJ_MULTI_CREDENTIALS; profileCredential = null; }
});

test('T-2260: a refused API key ends the turn at the first retry; a subscription and the flag off are left alone', async () => {
  const { credentialExtrasDb } = await import('@/modules/database/index.js');
  const { ownCredentialHandle } = await import('@/services/isolation/credential-choice.js');
  const retry = { type: 'system', subtype: 'api_retry', error: 'authentication_failed', error_status: 401, attempt: 1, max_retries: 10 };
  const run = async () => {
    script = [retry, retry, retry];
    pulled = 0;
    const ws = makeWs();
    await sdk.queryClaudeSDK('hello', { cwd: tmpCwd, permissionExecution: bindingPermission([]) }, ws).catch(() => {});
    const { code, reason } = ws.sent.find((frame) => frame.kind === 'error') ?? {};
    return { pulled, code, reason };
  };
  assert.equal((await run()).pulled, 3, 'flag off');
  process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  try {
    assert.equal((await run()).pulled, 3, 'the CLI may renew a subscription token between two tries');
    const id = credentialExtrasDb.createExtraKey(1, 'vendor:anthropic', 'Office').id;
    profileCredential = { ...ownCredentialHandle(1, 'claude'), credentialId: id };
    assert.deepEqual(await run(), { pulled: 1, code: 'credential_rejected', reason: undefined });
  } finally { delete process.env.NASSAJ_MULTI_CREDENTIALS; profileCredential = null; }
});

test('T-2260: only the provider\'s own refusal is told as one; its words are kept', async () => {
  const text = (value: string, extra: object = {}) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: value }] }, ...extra });
  const toolResult = (value: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: value }] } });
  const run = async (lines: Payload[], end: string) => {
    script = lines;
    dies = end;
    const ws = makeWs();
    await sdk.queryClaudeSDK('hello', { cwd: tmpCwd, permissionExecution: bindingPermission([]) }, ws).catch(() => {});
    const { code, reason } = ws.sent.find((frame) => frame.kind === 'error') ?? {};
    return { code, reason };
  };
  const other = { code: 'spawn_failed', reason: undefined };
  process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  try {
    assert.deepEqual(await run([], 'MCP server "github" failed to connect: 401 Unauthorized'), other, 'an MCP server');
    assert.deepEqual(await run([toolResult('curl: (22) The requested URL returned error: 401')], 'Claude Code process exited with code 1'), other, 'a tool');
    assert.deepEqual(await run([text('The log says "Invalid API key · Fix external API key".')], 'Claude Code process exited with code 1'), other, 'the model quoting it');
    const refusal = text('Invalid API key · Fix external API key', { error: 'authentication_failed' });
    assert.deepEqual(await run([refusal], 'Claude Code process exited with code 1'),
      { code: 'credential_rejected', reason: 'Invalid API key · Fix external API key' });
    assert.deepEqual(await run([{ ...refusal, parent_tool_use_id: 't1' }], 'Claude Code process exited with code 1'), other, 'a sub-agent');
  } finally { delete process.env.NASSAJ_MULTI_CREDENTIALS; }
});
