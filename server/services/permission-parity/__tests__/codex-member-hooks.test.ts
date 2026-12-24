/**
 * ADR-275 S13c (T-2261): what the member's Claude hooks answer at Codex's own events, without a Codex.
 * The same moments on the real CLI: codex-claude-rules.real-cli.test.ts.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { collectClaudeHooks, createClaudeHookRunner } from '@/services/permission-parity/claude-hook-runner.js';
import { createCodexMemberHooks } from '@/services/permission-parity/codex-member-hooks.js';
import { codexEventHookGroup, codexEventHookKey, codexPolicyConfigLines } from '@/services/permission-parity/codex-policy-flags.js';
import { startCodexPolicyServer } from '@/services/permission-parity/codex-policy-server.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's13c-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let chats = 0;

/** One Codex chat of a member with `hooks` (event → command); `ran` is the events his hooks saw. */
function chat(hooks: Record<string, string>, stopTurn?: (reason: string, agentId?: string) => Promise<void>) {
  const cwd = path.join(root, `c${chats += 1}`);
  fs.mkdirSync(cwd);
  const settings = { hooks: Object.fromEntries(Object.entries(hooks).map(([event, command]) =>
    [event, [{ hooks: [{ type: 'command', command: `echo ${event} >> ran; ${command}` }] }]])) };
  const env = { HOME: cwd, PATH: '/usr/bin:/bin' };
  const runner = createClaudeHookRunner({ hooks: collectClaudeHooks([{ label: 'managed policy settings', status: 'ok', settings }] as never, env),
    env, cwd, sessionId: 'thread', transcriptPath: '/dev/null', permissionMode: 'default' });
  const frames: Array<Record<string, unknown>> = [];
  const adapter = { toClaudeCalls: ({ tool, args }: { tool: string; args: { input: unknown } }) => [{ tool_name: tool, tool_input: args.input }] };
  const member = createCodexMemberHooks({ engine: { hooks: runner, adapter }, writer: { send: (frame: Record<string, unknown>) => frames.push(frame) }, cwd, stopTurn });
  member.setSession('thread');
  const at = async (event: string, payload: object = {}, failure?: { exitCode?: number }) =>
    (await member.answer({ hook_event_name: event, session_id: 'thread', cwd, ...payload }, failure)).output as Record<string, any>;
  const ran = () => (fs.existsSync(path.join(cwd, 'ran')) ? fs.readFileSync(path.join(cwd, 'ran'), 'utf8').trim().split('\n') : []);
  return { member, frames, at, ran, command: (event: string) => settings.hooks[event][0].hooks[0].command };
}

test('only the events the member has a hook for are installed', () => {
  assert.deepEqual(chat({}).member.events, []);
  assert.deepEqual(chat({ Stop: 'exit 0', SessionEnd: 'exit 0' }).member.events, ['Stop']);
  const lines = codexPolicyConfigLines({ groups: [], events: ['Stop'] });
  assert.deepEqual(lines.filter((line) => /^hooks\.(?!PreToolUse)/u.test(line)).map((line) => line.split('=')[0]), ['hooks.Stop']);
  assert.equal(codexEventHookKey('UserPromptSubmit'), '/<session-flags>/config.toml:user_prompt_submit:0:0');
});

test('a blocked message is an error in the chat; a blocked steer is only a line in it', async () => {
  const { at, frames } = chat({ UserPromptSubmit: 'if grep -q secret; then echo no-secrets >&2; exit 2; fi' });
  assert.equal((await at('UserPromptSubmit', { prompt: 'a secret' })).decision, 'block');
  assert.deepEqual(frames.map((frame) => [frame.kind, frame.code]), [['error', 'codex_prompt_blocked']]);
  assert.match(String(frames[0].content), /no-secrets/);
  frames.length = 0;
  assert.deepEqual(await at('UserPromptSubmit', { prompt: 'hi' }), {});
  assert.equal((await at('UserPromptSubmit', { prompt: 'secret again' })).decision, 'block');
  assert.deepEqual(frames.map((frame) => frame.kind), ['stream_end', 'status']);
});

test('PostToolUse feedback goes next to the tool\'s own result, never in its place', async () => {
  const { at } = chat({ PostToolUse: 'echo run-the-linter >&2; exit 2' });
  const answer = await at('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't', tool_response: 'ok' });
  assert.equal(answer.decision, undefined);
  assert.match(answer.hookSpecificOutput.additionalContext, /^PostToolUse hook feedback:\n[\s\S]*run-the-linter/);
});

test('a call Codex reported as failed runs PostToolUseFailure instead, with Claude\'s error text; it never ends the turn', async () => {
  const stops: string[] = [];
  const hooks = { PostToolUse: 'exit 0', PostToolUseFailure: `cat > seen; echo '{"continue":false,"decision":"block","reason":"look-again"}'` };
  const { at, ran, member } = chat(hooks, async (reason) => { stops.push(reason); });
  const tool = { tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: 't', tool_response: 'out' };
  const answer = await at('PostToolUse', tool, { exitCode: 3 });
  assert.match(answer.hookSpecificOutput.additionalContext, /^PostToolUseFailure hook feedback:\n[\s\S]*look-again/);
  assert.equal(answer.hookSpecificOutput.hookEventName, 'PostToolUse', 'Codex takes only its own event name');
  const seen = JSON.parse(fs.readFileSync(path.join(root, `c${chats}`, 'seen'), 'utf8'));
  assert.deepEqual([seen.hook_event_name, seen.error, seen.is_interrupt, seen.tool_response], ['PostToolUseFailure', 'Exit code 3\nout', false, undefined]);
  await at('PostToolUse', tool);
  assert.deepEqual([ran(), stops, member.events], [['PostToolUseFailure', 'PostToolUse'], [], ['PostToolUse']]);
  assert.deepEqual(chat({ PostToolUseFailure: 'exit 0' }).member.events, ['PostToolUse'], 'Codex has no event of its own for it');
});

test('a call whose end Codex never told: one line, only for a member with a PostToolUseFailure hook', () => {
  const { member, frames } = chat({ PostToolUseFailure: 'exit 0' });
  member.failureUnseen();
  member.failureUnseen();
  const lines = frames.filter((frame) => frame.kind === 'status').map((frame) => String(frame.text));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /PostToolUseFailure.*Codex.* \/ .*PostToolUseFailure.*Codex/u);
  const without = chat({ PostToolUse: 'exit 0' });
  without.member.failureUnseen();
  assert.deepEqual(without.frames, []);
});

test('PostToolUse `continue: false` ends the turn before Codex goes on: no feedback, no Stop hook', async () => {
  const stops: unknown[] = [];
  let interrupted = false;
  const { at, ran, member } = chat({ PostToolUse: `echo '{"continue":false,"stopReason":"enough"}'`, Stop: 'echo again >&2; exit 2' },
    async (...stop) => { stops.push(stop); await new Promise((resolve) => setTimeout(resolve, 50)); interrupted = true; });
  const tool = { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't', tool_response: 'ok' };
  assert.deepEqual(await at('PostToolUse', tool), {});
  assert.deepEqual([stops, interrupted], [[['enough', undefined]], true]);
  await at('PostToolUse', { ...tool, agent_id: 'kid' });
  assert.deepEqual(stops[1], ['enough', 'kid']);
  member.halt();
  assert.deepEqual(await at('Stop'), {});
  assert.deepEqual(ran(), ['PostToolUse', 'PostToolUse']);
});

test('only a SessionStart hook Codex really runs for this start is left to it', async () => {
  const own = { trustStatus: 'trusted', enabled: true, source: 'project', matcher: 'startup' };
  for (const [state, times] of [[own, 0], [{ ...own, matcher: null, source: 'user' }, 0], [{ ...own, matcher: 'resume' }, 1], [{ ...own, trustStatus: 'untrusted' }, 1],
    [{ ...own, enabled: false }, 1], [{ ...own, async: true }, 1], [{ ...own, source: 'sessionFlags' }, 1]] as const) {
    const { member, at, ran, command } = chat({ SessionStart: 'exit 0' });
    member.setNative({ data: [{ hooks: [{ eventName: 'sessionStart', command: command('SessionStart'), ...state }] }] });
    await at('SessionStart', { source: 'startup' });
    assert.equal(ran().length, times, JSON.stringify(state));
  }
});

test('a hook that decides something runs here even when Codex runs the same command', async () => {
  const events = { UserPromptSubmit: { prompt: 'x' }, PostToolUse: { tool_name: 'Bash', tool_input: {}, tool_response: '' }, Stop: { last_assistant_message: 'done' } };
  const { member, at, ran, command } = chat({ SessionStart: 'exit 0', ...Object.fromEntries(Object.keys(events).map((event) => [event, 'exit 0'])) });
  member.setNative({ data: [{ hooks: Object.keys(events).map((event) => ({ eventName: `${event[0].toLowerCase()}${event.slice(1)}`, command: command(event),
    trustStatus: 'trusted', enabled: true, source: 'user', matcher: null })) }] });
  await at('SessionStart', { source: 'startup' });
  for (const [event, payload] of Object.entries(events)) await at(event, payload);
  assert.deepEqual(ran(), ['SessionStart', ...Object.keys(events)]);
});

test('inside a helper only the tool hooks run', async () => {
  const { at, ran } = chat({ SessionStart: 'exit 0', Stop: 'exit 0', PostToolUse: 'exit 0' });
  await at('SessionStart', { session_id: 'helper' });
  await at('Stop', { agent_id: 'a1' });
  await at('PostToolUse', { agent_id: 'a1', tool_name: 'Bash', tool_input: {}, tool_response: '' });
  assert.deepEqual(ran(), ['PostToolUse']);
});

test('the end: StopFailure only after a failure, SessionEnd once', async () => {
  const good = chat({ StopFailure: 'exit 0', SessionEnd: 'exit 0' });
  await good.member.end();
  await good.member.end();
  assert.deepEqual(good.ran(), ['SessionEnd']);
  const bad = chat({ StopFailure: 'exit 0', SessionEnd: 'exit 0' });
  bad.member.fail('quota');
  await bad.member.end();
  assert.deepEqual(bad.ran(), ['StopFailure', 'SessionEnd']);
});

/** Runs the installed command of `event` as Codex does. */
function runHook(event: string, socket: string | undefined) {
  const child = spawn('/bin/sh', ['-c', codexEventHookGroup(event).hooks[0].command],
    { env: { PATH: '/usr/bin:/bin', ...(socket ? { NASSAJ_CODEX_POLICY_SOCKET: socket } : {}) } });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { out.stdout += chunk; });
  child.stderr.on('data', (chunk) => { out.stderr += chunk; });
  child.stdin.end(JSON.stringify({ hook_event_name: event }));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => child.on('close', (code) => resolve({ code, ...out })));
}

test('no answer from Nassaj: the message is refused, any other event goes on', async () => {
  const refused = await runHook('UserPromptSubmit', undefined);
  assert.deepEqual([refused.code, refused.stdout], [2, '']);
  assert.match(refused.stderr, /was not sent/);
  assert.equal((await runHook('Stop', undefined)).code, 1);
  const server = await startCodexPolicyServer({ decide: async () => ({ output: { decision: 'block', reason: 'go on' } }), memberShell: '/bin/sh' } as never);
  try {
    assert.deepEqual(JSON.parse((await runHook('Stop', server.socketPath)).stdout), { decision: 'block', reason: 'go on' });
  } finally { server.close(); }
});

test('SubagentStop sends its own sub-agent back, 8 times per task, without a word in the chat', async () => {
  const { member, at, ran, frames } = chat({ SubagentStop: 'tee -a seen >/dev/null; echo >> seen; echo kid-again >&2; exit 2', Stop: 'exit 0' });
  assert.deepEqual(member.events, ['Stop', 'SubagentStop']);
  const kid = (agent_id: string, turn_id = 't1') => at('SubagentStop', { agent_id, agent_type: 'default', turn_id, last_assistant_message: 'KID SAID' });
  for (let i = 0; i < 8; i += 1) assert.match((await kid('a')).reason, /Stop hook feedback:\n[\s\S]*kid-again/u, String(i));
  assert.deepEqual(await kid('a'), {}, 'the ninth time it may end');
  assert.equal((await kid('b')).decision, 'block', 'another sub-agent has its own count');
  assert.equal((await kid('a', 't2')).decision, 'block', 'a new task of the same one too');
  assert.deepEqual(await at('Stop'), {});
  assert.deepEqual(frames, []);
  const seen = fs.readFileSync(path.join(root, `c${chats}`, 'seen'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual([seen[0].agent_id, seen[0].agent_type, seen[0].last_assistant_message, seen[0].session_id], ['a', 'general-purpose', 'KID SAID', 'thread']);
  assert.deepEqual([0, 1, 10].map((i) => seen[i].stop_hook_active), [false, true, false]);
  assert.equal(ran().length, 12);
});

test('SubagentStop `continue: false` lets the sub-agent end; none runs for one a tool hook ended, nor once the turn was ended', async () => {
  const end = chat({ SubagentStop: `echo '{"continue":false,"stopReason":"x","decision":"block","reason":"y"}'` });
  assert.deepEqual(await end.at('SubagentStop', { agent_id: 'a' }), {});
  const { member, at, ran } = chat({ SubagentStop: 'echo more >&2; exit 2' });
  member.halt('a');
  assert.deepEqual(await at('SubagentStop', { agent_id: 'a' }), {});
  assert.equal((await at('SubagentStop', { agent_id: 'b' })).decision, 'block');
  member.halt();
  assert.deepEqual(await at('SubagentStop', { agent_id: 'b' }), {});
  assert.equal(ran().length, 1);
});
