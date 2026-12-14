/**
 * ADR-248 at the turn seam (AT10, AT12, AT16; qa round 1 H1, M1, M2, M6, M7).
 *
 * In the owner's terms:
 *   • a grant turn refused with HTTP 401 BEFORE its first result is relaunched ONCE on
 *     the same session, with a forced bearer renewal, a synthetic (not human) resume
 *     message that carries no file or image, and an Arabic notice sent only once the
 *     relaunch really starts; a second refusal stops with the second notice;
 *   • a 401 after the turn's result (a background wake-up) is not relaunched;
 *   • a turn on the member's own credential is never relaunched;
 *   • a token reaching T−10 min while an Agent tool runs does not cut the turn: the
 *     control channel closes only after the turn's result (H1);
 *   • AT16: the bearer in the turn env reaches no WS frame and no server log line.
 */
// T-1873: harness CLIs resolve to sandbox stubs, never the host's installs.
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { beforeEach, mock } from 'node:test';

type Step = Record<string, unknown> | { delayMs: number };
type Call = { arg: Record<string, unknown>; firstPrompt: Record<string, unknown> | null; promptClosedAt: number | null;
  resultAt: number | null };

let calls: Call[] = [];
let scripts: Step[][] = [];
let profileInputs: Array<Record<string, unknown>> = [];
let grantBearer: { source: string; expiresAt: number } | null = null;
/** Called as each query starts (T-2208: park the session just before the relaunch runs). */
let onQuery: ((n: number) => void) | null = null;
/** AT16: the grantor token the turn env carries must never reach a WS frame or a log. */
const SENTINEL_BEARER = `SENTINEL-WS-${process.pid}-${Date.now()}`;

const RESULT_OK = { type: 'result', subtype: 'success', is_error: false, session_id: 'grant-session', result: 'ok' };
const RESULT_401 = { type: 'result', subtype: 'success', is_error: true, api_error_status: 401,
  session_id: 'grant-session', result: 'OAuth token has expired' };

/** Reads the prompt stream in the background: its first message and when it closes (stdin end). */
function watchPrompt(call: Call): void {
  const prompt = call.arg.prompt as AsyncIterable<Record<string, unknown>> | string;
  if (typeof prompt === 'string') return;
  void (async () => {
    for await (const message of prompt) if (!call.firstPrompt) call.firstPrompt = message;
    call.promptClosedAt = Date.now();
  })();
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (arg: Record<string, unknown>) => {
      const call: Call = { arg, firstPrompt: null, promptClosedAt: null, resultAt: null };
      calls.push(call);
      onQuery?.(calls.length);
      watchPrompt(call);
      const steps = scripts.shift() ?? [RESULT_OK];
      return {
        async *[Symbol.asyncIterator]() {
          for (const step of steps) {
            if ('delayMs' in step) { await new Promise((resolve) => setTimeout(resolve, step.delayMs as number)); continue; }
            if (step.type === 'result' && call.resultAt === null) call.resultAt = Date.now();
            yield step;
          }
        },
        interrupt: async () => undefined,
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
    resolveClaudeRunProfileOrThrow: async (input: Record<string, unknown>) => {
      profileInputs.push(input);
      return {
        env: { ...((input.baseEnv as NodeJS.ProcessEnv | undefined) ?? {}),
          ...(grantBearer ? { CLAUDE_CODE_OAUTH_TOKEN: SENTINEL_BEARER } : {}) },
        effectiveEngine: null,
        engineHosts: null,
        pin: { storedEngine: input.sessionId ? 'claude' : null },
        credential: { principalId: 2, grantedBy: grantBearer ? 2 : null, unit: 'claude', ownOnly: false,
          ...(grantBearer ? { grantBearer } : {}) },
      };
    },
  },
});

{
  const memberDb = await import('@/modules/database/index.js');
  await memberDb.initializeDatabase();
  if (!memberDb.userDb.getUserById(1)) memberDb.userDb.createUser('member-1', 'hash', 'user');
}
const sdk = await import('./claude-sdk.js') as unknown as {
  queryClaudeSDK: (prompt: string, options: Record<string, unknown>, ws: unknown) => Promise<unknown>;
};
const { GRANT_RELAUNCH_NOTICE_AR, GRANT_RESUME_PROMPT, GRANT_STOP_NOTICE_AR } = await import(
  './services/isolation/claude-grant-relaunch.js'
);
const { GRANT_EXPIRY_LEAD_MS } = await import('./services/isolation/claude-grant-own-dir.js');

function writer() {
  const sent: Record<string, unknown>[] = [];
  return { sent, userId: 1, ws: { readyState: 1 }, send: (payload: Record<string, unknown>) => sent.push(payload) };
}

const noticeTexts = (sent: Record<string, unknown>[]) => sent
  .filter((frame) => frame.kind === 'notice' && String(frame.noticeCode).startsWith('grant_'))
  .map((frame) => frame.content);

/** Runs `fn` in a sandbox config dir with every console line captured (AT16). */
async function inSandbox(fn: () => Promise<void>): Promise<string[]> {
  const configDir = fs.mkdtempSync('/var/tmp/adr244-relaunch-');
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const sink = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  Object.assign(console, { log: sink, warn: sink, error: sink, info: sink });
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = old;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
  return lines;
}

beforeEach(() => {
  calls = [];
  scripts = [];
  profileInputs = [];
  grantBearer = { source: 'oauth', expiresAt: Date.now() + 6 * 3_600_000 };
  onQuery = null;
});

test('T-2208: the grant relaunch is not a member message: it does not release a parked session', async () => {
  const park = await import('./modules/peer-relay/peer-park.js');
  park.resetPeerParkForTests();
  scripts = [[RESULT_401], [RESULT_OK]];
  onQuery = (n) => { if (n === 2) park.parkPeerRowsAfterHumanStop('grant-session'); };
  await inSandbox(async () => {
    await sdk.queryClaudeSDK('long task', { sessionId: 'grant-session', cwd: process.cwd() }, writer());
  });
  assert.equal(calls.length, 2, 'the relaunch ran');
  assert.equal(park.isPeerSessionParked('grant-session'), true);
  park.releaseParkedPeerRowsForTurn('grant-session', { authenticationKind: 'session' });
});

test('a grant 401 relaunches once: synthetic resume, no files, forced renewal, notice after start; no bearer in frames or logs', async () => {
  scripts = [[RESULT_401], [RESULT_OK]];
  const ws = writer();
  const lines = await inSandbox(async () => {
    await sdk.queryClaudeSDK('long task', { sessionId: 'grant-session', cwd: process.cwd(),
      files: [{ name: 'a.txt', content: 'FILE-BODY' }] }, ws);
  });
  assert.equal(calls.length, 2);
  assert.equal((calls[1].arg.options as Record<string, unknown>).resume, 'grant-session');
  assert.equal(profileInputs[0].grantBearer, 'refresh');
  assert.equal(profileInputs[1].grantBearer, 'force');
  const resume = calls[1].firstPrompt as Record<string, any>;
  assert.equal(resume.isSynthetic, true, 'M1: the resume is not a human message');
  assert.equal(resume.origin, undefined);
  assert.equal(resume.message.content, GRANT_RESUME_PROMPT);
  assert.ok(!JSON.stringify(resume).includes('FILE-BODY'), 'M2: the relaunch carries no file');
  assert.deepEqual(noticeTexts(ws.sent), [GRANT_RELAUNCH_NOTICE_AR]);
  assert.ok(!JSON.stringify(ws.sent).includes(SENTINEL_BEARER), 'AT16: no bearer in any WS frame');
  assert.ok(!lines.join('\n').includes(SENTINEL_BEARER), 'AT16: no bearer in any log line');
});

test('a second 401 stops with the second notice; no third launch', async () => {
  scripts = [[RESULT_401], [RESULT_401], [RESULT_401]];
  const ws = writer();
  await inSandbox(() => sdk.queryClaudeSDK('long task', { sessionId: 'grant-session', cwd: process.cwd() }, ws).then(() => {}));
  assert.equal(calls.length, 2);
  assert.deepEqual(noticeTexts(ws.sent), [GRANT_RELAUNCH_NOTICE_AR, GRANT_STOP_NOTICE_AR]);
});

test('M2: a 401 after the turn result (a background wake-up) is not relaunched', async () => {
  scripts = [[RESULT_OK, RESULT_401]];
  const ws = writer();
  await inSandbox(() => sdk.queryClaudeSDK('task', { sessionId: 'grant-session', cwd: process.cwd() }, ws).then(() => {}));
  assert.equal(calls.length, 1);
  assert.deepEqual(noticeTexts(ws.sent), []);
});

test('a turn on the member own credential is never relaunched', async () => {
  grantBearer = null;
  scripts = [[RESULT_401]];
  const ws = writer();
  await inSandbox(() => sdk.queryClaudeSDK('own task', { sessionId: 'grant-session', cwd: process.cwd() }, ws).then(() => {}));
  assert.equal(calls.length, 1);
  assert.deepEqual(noticeTexts(ws.sent), []);
});

test('a gated first run with no re-admission seam is not relaunched; no "restarted" notice', async () => {
  scripts = [[RESULT_401]];
  const ws = writer();
  const execution = {
    consume: () => true, markStarted: () => undefined, settle: () => undefined, notStarted: () => undefined,
    attachChildIdentity: () => undefined,
  };
  await inSandbox(() => sdk.queryClaudeSDK('gated', { sessionId: 'grant-session', cwd: process.cwd(),
    permissionExecution: execution }, ws).then(() => {}));
  assert.equal(calls.length, 1);
  assert.deepEqual(noticeTexts(ws.sent), [GRANT_STOP_NOTICE_AR]);
});

test('H1: an Agent running when the token reaches T−10 min is not cut; input closes after the result', async () => {
  grantBearer = { source: 'oauth', expiresAt: Date.now() + GRANT_EXPIRY_LEAD_MS + 40 };
  scripts = [[
    { type: 'assistant', session_id: 'grant-session', parent_tool_use_id: null,
      message: { role: 'assistant', model: 'claude', content: [{ type: 'tool_use', id: 'tu-1', name: 'Agent', input: {} }] } },
    { delayMs: 250 },
    RESULT_OK,
  ]];
  const ws = writer();
  await inSandbox(() => sdk.queryClaudeSDK('agent work', { sessionId: 'grant-session', cwd: process.cwd() }, ws).then(() => {}));
  const [call] = calls;
  assert.ok(call.resultAt !== null);
  assert.ok(call.promptClosedAt === null || call.promptClosedAt >= (call.resultAt as number),
    'the control channel stays open until the turn result');
});
