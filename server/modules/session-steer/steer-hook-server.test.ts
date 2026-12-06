/**
 * T-2126 / ADR-237 D5, D6, D8 — the loopback listener that answers the CLI's
 * http hooks. Real HTTP on 127.0.0.1; the run side (`decide`, `abort`) is a stub.
 * Acceptance 6 (listener death), 7 (bad token / session mismatch / replay /
 * oversize), 11 (one allow per tool_use_id) and 14 (log line) live here.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test, { afterEach, beforeEach, mock } from 'node:test';

import {
  createSteerHookServer, STEER_HOOK_BODY_LIMIT, STEER_HOOK_RATE_PER_SECOND, STEER_HOOK_TOKEN_HEADER,
} from './steer-hook-server.js';
import type { SteerHookDecideResult, SteerHookServer } from './steer-hook-server.js';

let server: SteerHookServer;
let logs: string[];
let clock: number;
let decided: Array<{ toolName: unknown; toolUseId: string }>;
let armed: number;
let aborted: number;
let decision: SteerHookDecideResult | Error;

const SID = 'hook-session-1';
const allowOut = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };

function register(sessionId: string | null = SID) {
  return server.register({
    runId: 'run-1',
    sessionId: () => sessionId,
    onPromptSubmit: () => { armed += 1; },
    decide: async (call) => {
      decided.push({ toolName: call.toolName, toolUseId: call.toolUseId });
      if (decision instanceof Error) throw decision;
      return decision;
    },
    abort: () => { aborted += 1; },
  });
}

async function post(body: unknown, token: string | null, raw?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers[STEER_HOOK_TOKEN_HEADER] = token;
  const res = await fetch(server.url()!, { method: 'POST', headers, body: raw ?? JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

const tool = (id: string, extra: Record<string, unknown> = {}) => ({
  hook_event_name: 'PreToolUse', session_id: SID, tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/x' },
  tool_use_id: id, ...extra,
});
const prompt = (sid = SID) => ({ hook_event_name: 'UserPromptSubmit', session_id: sid, prompt: 'secret prompt text' });
const verdictOf = (json: any) => json?.hookSpecificOutput?.permissionDecision ?? (json?.decision === 'block' ? 'block' : 'none');

beforeEach(async () => {
  logs = []; clock = 1_000_000; decided = []; armed = 0; aborted = 0;
  decision = { output: allowOut, steered: true, policy: 'forced', decision: 'allow' };
  server = createSteerHookServer({ log: (line) => logs.push(line), now: () => clock });
  await server.start();
});

afterEach(async () => {
  await server.close();
});

test('listens on loopback with an ephemeral port', () => {
  assert.match(server.url()!, /^http:\/\/127\.0\.0\.1:\d+\/steer-hook$/u);
});

test('acceptance 7: missing or wrong token → 401 before the body is parsed', async () => {
  register();
  assert.equal((await post(tool('t1'), null)).status, 401);
  assert.equal((await post(tool('t1'), 'not-the-token')).status, 401);
  assert.equal((await post(null, 'wrong', '{not json')).status, 401, 'a bad body never reaches the parser');
  assert.deepEqual(decided, []);
});

test('acceptance 7: a body over 64KB is rejected and never decided', async () => {
  const { token } = register();
  const big = tool('t-big', { tool_input: { command: 'x'.repeat(STEER_HOOK_BODY_LIMIT + 10) } });
  const res = await post(big, token).catch(() => ({ status: 413, json: null }));
  assert.equal(res.status, 413);
  assert.deepEqual(decided, []);
  assert.equal(STEER_HOOK_BODY_LIMIT, 64 * 1024);
});

test('D5: a UserPromptSubmit with the token and the run\'s session arms the run', async () => {
  const { token } = register();
  const res = await post(prompt(), token);
  assert.deepEqual([res.status, res.json], [200, {}]);
  assert.equal(armed, 1);
  assert.ok(!logs.join('\n').includes('secret prompt text'));
});

test('acceptance 7: session mismatch → PreToolUse deny, UserPromptSubmit blocked and the run stays unproven', async () => {
  const { token } = register();
  assert.equal(verdictOf((await post(prompt('other-session'), token)).json), 'block');
  assert.equal(armed, 0);
  assert.equal(verdictOf((await post(tool('t1', { session_id: 'other-session' }), token)).json), 'deny');
  assert.deepEqual(decided, []);
});

test('a brand-new run binds the first session it hears and refuses any other afterwards', async () => {
  const { token } = register(null);
  await post(prompt('fresh-session'), token);
  assert.equal(armed, 1);
  assert.equal(verdictOf((await post(tool('t1', { session_id: 'fresh-session' }), token)).json), 'allow');
  assert.equal(verdictOf((await post(tool('t2', { session_id: 'intruder' }), token)).json), 'deny');
});

test('acceptance 11: one decision per tool_use_id — the same id again is denied without asking', async () => {
  const { token } = register();
  assert.equal(verdictOf((await post(tool('toolu_1'), token)).json), 'allow');
  assert.equal(verdictOf((await post(tool('toolu_1'), token)).json), 'deny');
  assert.equal(decided.length, 1);
  assert.equal(verdictOf((await post(tool('', {}), token)).json), 'deny', 'an empty tool_use_id is refused');
  assert.equal(verdictOf((await post({ ...tool('x'), tool_use_id: undefined }, token)).json), 'deny');
});

test('a decide failure is a deny, never a pass', async () => {
  const { token } = register();
  decision = new Error('boom');
  assert.equal(verdictOf((await post(tool('t1'), token)).json), 'deny');
});

test('rate limit: more than 20 requests per second per token are refused', async () => {
  const { token } = register();
  decision = { output: {}, steered: false, policy: 'off', decision: 'pass' };
  const statuses: number[] = [];
  for (let i = 0; i <= STEER_HOOK_RATE_PER_SECOND; i += 1) statuses.push((await post(tool(`r${i}`), token)).status);
  assert.equal(statuses.filter(s => s === 200).length, STEER_HOOK_RATE_PER_SECOND);
  assert.equal(statuses.at(-1), 429);
  clock += 1001;
  assert.equal((await post(tool('r-later'), token)).status, 200);
});

test('revoke: the token stops working at once', async () => {
  const reg = register();
  reg.revoke();
  assert.equal((await post(tool('t1'), reg.token)).status, 401);
  assert.equal(server.size(), 0);
});

test('acceptance 14: one [STEER-HOOK] line per tool decision with latency, never the token or the input', async () => {
  const { token } = register();
  await post(tool('toolu_log'), token);
  const line = logs.find(l => l.startsWith('[STEER-HOOK] '));
  assert.ok(line, logs.join('\n'));
  assert.match(line!, /^\[STEER-HOOK\] run=run-1 tool=Bash tool_use_id=toolu_log steered=true policy=forced decision=allow latency_ms=\d+$/u);
  assert.ok(!logs.join('\n').includes(token));
  assert.ok(!logs.join('\n').includes('rm -rf'));
});

test('acceptance 6: listener death aborts every registered run and revokes every token', async () => {
  const a = register();
  const b = register('hook-session-2');
  const deadUrl = server.url()!;
  server.__failForTests(new Error('EADDRNOTAVAIL'));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(aborted, 2);
  assert.equal(server.size(), 0);
  await assert.rejects(fetch(deadUrl, { method: 'POST', headers: { [STEER_HOOK_TOKEN_HEADER]: a.token }, body: '{}' }));
  // An orphan CLI that reaches a restarted listener still holds only a revoked token.
  await server.start();
  assert.equal((await post(tool('t-orphan'), a.token)).status, 401);
  assert.equal((await post(tool('t-orphan'), b.token)).status, 401);
  assert.deepEqual(decided, []);
  assert.ok(logs.some(l => l.startsWith('[STEER-HOOK-LOST]')));
});

test('only POST to the hook path is served', async () => {
  const { token } = register();
  const res = await fetch(server.url()!, { method: 'GET', headers: { [STEER_HOOK_TOKEN_HEADER]: token } });
  assert.equal(res.status, 405);
});

test('qa r1 #3: concurrent first starts share one listener; close leaves none behind', async () => {
  const fresh = createSteerHookServer({ log: (line) => logs.push(line), now: () => clock });
  const created = mock.method(http, 'createServer');
  const urls = await Promise.all([fresh.start().then(() => fresh.url()), fresh.start().then(() => fresh.url())]);
  created.mock.restore();
  assert.equal(created.mock.callCount(), 1, 'one listener is created, never an orphan second one');
  assert.equal(urls[0], urls[1], 'both callers see the same listener');
  await fresh.close();
  for (const url of new Set(urls)) {
    await assert.rejects(fetch(url!, { method: 'POST', body: '{}' }), 'no orphan listener stays bound');
  }
  assert.ok(!logs.some(l => l.startsWith('[STEER-HOOK-LOST] reason=error')), 'no later error tears live runs down');
});

test('qa r1 #4: a parallel burst in an un-steered run (subagents, parallel tools) is never refused', async () => {
  const { token } = register();
  decision = { output: {}, steered: false, policy: 'off', decision: 'pass' };
  const statuses = await Promise.all(Array.from({ length: 200 }, (_, i) => post(tool(`burst${i}`), token).then(r => r.status)));
  assert.deepEqual([...new Set(statuses)], [200]);
});

test('qa r1 #5: a token revoked while its decision is in flight yields a deny, and the decision is aborted', async () => {
  let signal: AbortSignal | undefined;
  let release = () => {};
  const reg = server.register({
    runId: 'run-1', sessionId: () => SID, onPromptSubmit: () => {}, abort: () => {},
    decide: async (call) => {
      signal = (call as { signal?: AbortSignal }).signal;
      await new Promise<void>((r) => { release = r; });
      return { output: allowOut, steered: true, policy: 'forced', decision: 'allow' };
    },
  });
  const pending = post(tool('t-revoked'), reg.token);
  await new Promise(r => setTimeout(r, 20));
  reg.revoke();
  assert.equal(signal?.aborted, true, 'the starter question is withdrawn on revoke');
  release();
  assert.equal(verdictOf((await pending).json), 'deny');
});

test('qa r1 #8: an un-steered pass is not logged; a steered or non-pass decision is', async () => {
  const { token } = register();
  decision = { output: {}, steered: false, policy: 'off', decision: 'pass' };
  await post(tool('t-quiet'), token);
  assert.equal(logs.filter(l => l.startsWith('[STEER-HOOK] ')).length, 0);
  decision = { output: {}, steered: true, policy: 'off', decision: 'pass' };
  await post(tool('t-loud'), token);
  assert.equal(logs.filter(l => l.startsWith('[STEER-HOOK] ')).length, 1);
});
