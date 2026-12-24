/**
 * ADR-275 S13 (T-2261): the member's turn hooks (SessionStart, UserPromptSubmit, Stop, StopFailure,
 * SessionEnd) off Claude, as measured on Claude 2.1.355
 * (fixtures/claude-live/member-hooks-2.1.355.json).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { collectClaudeHooks, createClaudeHookRunner } from '@/services/permission-parity/claude-hook-runner.js';
import { createClaudeTurnHooks } from '@/services/permission-parity/claude-turn-hooks.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's13-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let turns = 0;

const json = (value: unknown) => `printf '%s' '${JSON.stringify(value)}'`;
type Hook = string | { command: string; matcher?: string; timeout?: number };

/** One turn over real hook processes; `events` is what ran, with each hook's input. */
function turn(hooks: Record<string, Hook>, { resumed = false } = {}) {
  const cwd = path.join(root, `t${turns += 1}`);
  fs.mkdirSync(cwd);
  const settings = { hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd'].map((event) => {
    const hook = typeof hooks[event] === 'object' ? hooks[event] as { command: string; matcher?: string; timeout?: number } : { command: (hooks[event] ?? 'exit 0') as string };
    return [event, [{ ...(hook.matcher ? { matcher: hook.matcher } : {}), hooks: [{ type: 'command', ...(hook.timeout ? { timeout: hook.timeout } : {}),
      command: `tee -a events > in; echo >> events; ${hook.command}` }] }]];
  })) };
  const env = { HOME: cwd, PATH: '/usr/bin:/bin' };
  const runner = createClaudeHookRunner({ hooks: collectClaudeHooks([{ label: 'managed policy settings', status: 'ok', settings }] as never, env),
    env, cwd, sessionId: 's1', transcriptPath: '/t.jsonl', permissionMode: 'default' });
  const said: string[] = [];
  const events = () => (fs.existsSync(path.join(cwd, 'events')) ? fs.readFileSync(path.join(cwd, 'events'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { ...createClaudeTurnHooks({ hooks: runner, resumed, say: (text: string) => said.push(text), log: () => {} }), said, events, names: () => events().map((event) => event.hook_event_name) };
}

test('order and input of a whole turn', async () => {
  const run = turn({});
  assert.deepEqual(await run.open('hi'), { blocked: false, additionalContext: [], notices: [] });
  assert.equal(await run.stop('bye'), null);
  await run.finish(null);
  await run.finish(null);
  assert.deepEqual(run.names(), ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'], 'SessionEnd once');
  const base = { session_id: 's1', transcript_path: '/t.jsonl', cwd: run.events()[0].cwd };
  assert.deepEqual(run.events(), [
    { ...base, hook_event_name: 'SessionStart', source: 'startup' },
    { ...base, permission_mode: 'default', hook_event_name: 'UserPromptSubmit', prompt: 'hi' },
    { ...base, permission_mode: 'default', hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'bye', background_tasks: [], session_crons: [] },
    { ...base, hook_event_name: 'SessionEnd', reason: 'other' },
  ]);
});

test('SessionStart: its output reaches the model before the prompt hook\'s, and it blocks nothing', async () => {
  const plain = await turn({ SessionStart: 'echo RULES', UserPromptSubmit: 'echo NOTE' }).open('hi');
  assert.deepEqual(plain.additionalContext, ['SessionStart:startup hook success: RULES', 'NOTE']);
  const context = await turn({ SessionStart: json({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'RULES' } }) }).open('hi');
  assert.deepEqual(context.additionalContext, ['SessionStart hook additional context: RULES']);
  for (const command of ['echo OUT; echo ERR >&2; exit 2', 'echo OUT; exit 1', json({ decision: 'block', reason: 'no' }), json({ continue: false }), json({ systemMessage: 'x' })]) {
    const result = await turn({ SessionStart: command }).open('hi');
    assert.deepEqual([result.blocked, result.additionalContext], [false, []], command);
  }
});

test('SessionStart: a resumed chat is "resume", and the matcher tests the source', async () => {
  assert.equal((await turn({ SessionStart: { command: 'echo R', matcher: 'resume' } }).open('hi')).additionalContext.length, 0);
  const resumed = turn({ SessionStart: { command: 'echo R', matcher: 'resume' } }, { resumed: true });
  assert.deepEqual((await resumed.open('hi')).additionalContext, ['SessionStart:resume hook success: R']);
  assert.equal(resumed.events()[0].source, 'resume');
  assert.equal((await turn({ SessionStart: { command: 'echo R', matcher: 'startup|compact' } }).open('hi')).additionalContext.length, 1);
});

test('a blocked prompt still ends the session, with no Stop', async () => {
  const run = turn({ UserPromptSubmit: 'echo no >&2; exit 2' });
  const gate = await run.open('hi');
  assert.deepEqual([gate.blocked, gate.reason], [true, 'no']);
  await run.finish(null);
  assert.deepEqual(run.names(), ['SessionStart', 'UserPromptSubmit', 'SessionEnd']);
});

test('Stop: a block, exit 2 or context sends the model on; the next Stop knows it', async () => {
  const once = (then: string) => `if grep -q '"stop_hook_active":true' in; then exit 0; fi; ${then}`;
  for (const [command, text] of [
    [json({ decision: 'block', reason: 'run the tests' }), 'Stop hook feedback:\nrun the tests'],
    [json({ decision: 'block' }), 'Stop hook feedback:\nBlocked by hook'],
    ['echo run the tests >&2; exit 2', 'Stop hook feedback:\nrun the tests'],
    [json({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'CTX' } }), 'Stop hook additional context: CTX'],
  ]) {
    const run = turn({ Stop: once(command) });
    assert.ok((await run.stop('one'))?.includes(text), text);
    assert.equal(await run.stop('two'), null);
    assert.deepEqual(run.events().map((event) => event.stop_hook_active), [false, true]);
  }
});

test('Stop: plain output, a failure and continue false end the turn; systemMessage is for the member', async () => {
  for (const command of ['echo CTX', 'echo x >&2; exit 1', json({ continue: false, decision: 'block', reason: 'go on' })]) {
    assert.equal(await turn({ Stop: command }).stop('x'), null, command);
  }
  const stopped = turn({ Stop: json({ continue: false, stopReason: 'enough', systemMessage: 'SYS' }) });
  assert.equal(await stopped.stop('x'), null);
  assert.deepEqual(stopped.said, ['Stop says: SYS', 'enough']);
});

test('Stop: a hook that always blocks is overridden after 8 continuations', async () => {
  const run = turn({ Stop: json({ decision: 'block', reason: 'again' }) });
  let sent = 0;
  while (await run.stop('x') !== null) sent += 1;
  assert.equal(sent, 8);
  assert.equal(run.events().length, 9);
  assert.match(run.said.join(), /9/u);
});

test('a failed turn runs StopFailure, never Stop', async () => {
  const run = turn({});
  await run.open('hi');
  await run.finish('API Error: 400');
  assert.deepEqual(run.names(), ['SessionStart', 'UserPromptSubmit', 'StopFailure', 'SessionEnd']);
  const { error, last_assistant_message: last, permission_mode: mode } = run.events()[2];
  assert.deepEqual([error, last, mode], ['unknown', 'API Error: 400', undefined]);
});

test('default time limits: 600 s, 30 s for a prompt hook, 1.5 s for SessionEnd, a hook\'s own limit wins', async () => {
  const hook = (extra = {}) => [{ hooks: [{ type: 'command', command: 'x', ...extra }] }];
  const collected = collectClaudeHooks([{ label: 'managed policy settings', status: 'ok', settings: { hooks: {
    Stop: hook(), UserPromptSubmit: hook(), SessionEnd: [...hook(), ...hook({ timeout: 5 })] } } }] as never, {});
  assert.deepEqual([collected.Stop[0].timeout, collected.UserPromptSubmit[0].timeout, collected.SessionEnd.map((entry) => entry.timeout)], [600, 30, [1.5, 5]]);
  const run = turn({ SessionEnd: 'sleep 4; echo done > done' });
  await run.open('hi');
  const started = Date.now();
  await run.finish(null);
  assert.ok(Date.now() - started < 3000);
});
