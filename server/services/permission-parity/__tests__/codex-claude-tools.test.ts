/** ADR-275 S6b (T-2261): how each Codex call reads as Claude calls. */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { CODEX_TOOL_CODES, CodexToolDenied, toClaudeCalls } from '../codex-claude-tools.js';

const cwd = '/srv/project';
const ctx = { cwd, home: '/srv/home', env: { CODEX_HOME: '/srv/srv/member' } };
const calls = (tool: string, input: unknown, at = cwd) => toClaudeCalls({ tool, args: { input, cwd: at } }, ctx);
const denied = (code: string) => (error: unknown) => error instanceof CodexToolDenied && error.code === code;

test('a command is Claude\'s Bash call; one run in another directory says so', () => {
  assert.deepEqual(calls('Bash', { command: 'ls' }), [{ tool_name: 'Bash', tool_input: { command: 'ls' }, cls: 'bash', bashCwd: cwd }]);
  assert.equal(calls('Bash', { command: 'ls' }, "/srv/it's")[0].tool_input.command, "cd '/srv/it'\\''s' && ls");
  assert.throws(() => calls('Bash', { cmd: 'ls' }), denied(CODEX_TOOL_CODES.input));
});

test('each file of a patch is one edit, also when the patch is inside a command', () => {
  const body = '*** Begin Patch\n*** Add File: a.txt\n+x\n*** Add File: b.txt\n+y\n*** End Patch';
  const files = (list: Array<{ cls: string; tool_input: { file_path?: string } }>) => list.filter((call) => call.cls === 'edit').map((call) => call.tool_input.file_path);
  const wanted = [path.join(cwd, 'a.txt'), path.join(cwd, 'b.txt')];
  assert.deepEqual(files(calls('apply_patch', { command: body })), wanted);
  assert.deepEqual(files(calls('Bash', { command: `apply_patch <<'EOF'\n${body}\nEOF` })), wanted);
});

test('images, MCP tools and sub-agents carry Claude\'s names; an unknown tool is denied', () => {
  assert.deepEqual(calls('view_image', { path: 'p.png' })[0].tool_input, { file_path: path.join(cwd, 'p.png') });
  assert.equal(calls('mcp__mail__send', { to: 'x' })[0].tool_name, 'mcp__mail__send');
  for (const name of ['spawn_agent', 'multi_agent_v1spawn_agent', 'collaborationspawn_agent']) assert.equal(calls(name, { message: 'go' })[0].tool_name, 'Task');
  assert.equal(calls('collaborationwait_agent', {})[0].cls, 'free');
  for (const name of ['new_tool', 'toString', '__proto__']) assert.throws(() => calls(name, {}), denied(CODEX_TOOL_CODES.unreviewed));
  assert.throws(() => calls('Bash', ['ls']), denied(CODEX_TOOL_CODES.input));
});

test('a sub-agent call keeps the model it chose, so a rule that requires one can see it (B-2253)', () => {
  const chosen = { task_name: 'check', agent_type: 'devops', message: 'go', fork_turns: 'none', model: 'gpt-6.3-astra', reasoning_effort: 'medium' };
  for (const name of ['spawn_agent', 'multi_agent_v1spawn_agent', 'collaborationspawn_agent']) {
    assert.deepEqual(calls(name, chosen)[0].tool_input, { description: 'check', prompt: 'go', subagent_type: 'devops', model: 'gpt-6.3-astra' });
    for (const model of [undefined, null, 7]) assert.equal('model' in calls(name, { ...chosen, model })[0].tool_input, false);
  }
});
