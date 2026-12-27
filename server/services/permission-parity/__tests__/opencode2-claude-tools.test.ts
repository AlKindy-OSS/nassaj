/**
 * ADR-268 §4a (S2): the OpenCode 2 tool map against the tool catalog and hook inputs captured
 * from the real 2.6.4 binary (adapter/gen2/__fixtures__/opencode-2.6.4, capture-fixtures.ts).
 * Every tool the binary lists is mapped or refused; `execute` and the catalog tools are
 * refused; each reviewed tool's fields are exactly its schema's properties.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { OPENCODE2_REVIEWED_TOOLS, OPENCODE2_TOOL_MAP, opencode2AbsolutePath, toClaudeCalls2 } from '../opencode2-claude-tools.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../../../modules/providers/list/opencode/adapter/gen2/__fixtures__/opencode-2.6.4');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const CTX = { cwd: '/work', home: '/home/user', mcpServers: ['echo'] };
const denialOf = (tool: string, args: Record<string, unknown> = {}) => {
  try {
    toClaudeCalls2({ tool, args }, CTX);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

test('every tool the 2.6.4 binary lists is either mapped or refused', () => {
  const ids: string[] = fixture('tool-ids.json');
  const reviewed = ids.filter((id) => OPENCODE2_REVIEWED_TOOLS.includes(id));
  const catalog = ids.filter((id) => !OPENCODE2_REVIEWED_TOOLS.includes(id));
  assert.deepEqual(reviewed.sort(), ['edit', 'glob', 'grep', 'patch', 'question', 'read', 'shell', 'skill', 'subagent',
    'webfetch', 'websearch', 'write']);
  assert.deepEqual(catalog, OPENCODE2_TOOL_MAP.catalog, 'L1 denies exactly the catalog the binary lists');
  for (const id of catalog) assert.match(denialOf(id) ?? '', /not reviewed for Claude parity/u, id);
});

test('catalog ids stay reserved even if their prefixes are configured MCP servers', () => {
  for (const tool of OPENCODE2_TOOL_MAP.catalog) {
    const server = tool.split('_')[0]!;
    const ctx = { ...CTX, mcpServers: [server] };
    assert.throws(() => toClaudeCalls2({ tool, args: {} }, ctx), /not reviewed for Claude parity/u, tool);
    assert.equal(toClaudeCalls2({ tool: `${server}_ordinary`, args: {} }, ctx)[0].tool_name, `mcp__${server}__ordinary`);
  }
});

test('Code Mode `execute` is refused whatever its arguments', () => {
  for (const args of [{}, { code: 'fetch("https://example.com")' }]) {
    assert.match(denialOf('execute', args) ?? '', /Code Mode \(execute\) is not available/u);
  }
});

test('each reviewed tool reads exactly the properties its 2.6.4 schema declares', () => {
  const catalog: Record<string, { properties?: Record<string, unknown> }> = fixture('tool-catalog.json');
  for (const [tool, entry] of Object.entries(OPENCODE2_TOOL_MAP.tools)) {
    if (entry.cls === 'denied' || !catalog[tool]) continue;
    const declared = Object.keys(catalog[tool].properties ?? {}).sort();
    assert.deepEqual([...Object.keys(entry.fields), ...entry.ignored].sort(), declared, tool);
  }
  assert.ok(!catalog.patch, 'patch is not offered to an OpenAI-compatible model; its schema is reviewed by name');
});

test('the captured hook inputs map to Claude calls', () => {
  const before = (fixture('hook-inputs.json') as Array<{ kind: string; input: { tool: string; input: Record<string, unknown> } }>)
    .filter((entry) => entry.kind === 'before');
  const mapped = before.map(({ input }) => toClaudeCalls2({ tool: input.tool, args: input.input }, CTX)[0]);
  assert.deepEqual(mapped.map((call) => call.tool_name), ['Bash', 'Read', 'mcp__echo__echo', 'Task', 'Bash']);
  assert.deepEqual(mapped[1].tool_input, { file_path: '/work/missing-file.txt' });
  assert.deepEqual(mapped[3].tool_input, { description: 'probe', prompt: 'subagent task', subagent_type: 'general' });
});

test('`~` is expanded from HOME as OpenCode 2 does; another leading `~` is refused', () => {
  assert.equal(opencode2AbsolutePath('~/notes.txt', CTX), '/home/user/notes.txt');
  assert.equal(opencode2AbsolutePath('~', CTX), '/home/user');
  assert.equal(opencode2AbsolutePath('src/a.ts', CTX), '/work/src/a.ts');
  assert.deepEqual(toClaudeCalls2({ tool: 'glob', args: { pattern: '*.env', path: '~' } }, CTX)[0].tool_input,
    { pattern: '*.env', path: '/home/user' });
  assert.match(denialOf('read', { path: '~root/.ssh/id_rsa' }) ?? '', /is not supported/u);
});

test('unreviewed fields and wrong types are refused; patch uses the apply_patch grammar', () => {
  assert.match(denialOf('read', { path: 'a', filePath: 'b' }) ?? '', /field "filePath" of read/u);
  assert.match(denialOf('shell', { command: 1 }) ?? '', /must be a string/u);
  const calls = toClaudeCalls2({ tool: 'patch', args: { patchText: '*** Begin Patch\n*** Add File: n.txt\n+hi\n*** End Patch' } }, CTX);
  assert.deepEqual(calls, [{ tool_name: 'Write', tool_input: { file_path: '/work/n.txt', content: 'hi' }, cls: 'edit' }]);
  assert.deepEqual(toClaudeCalls2({ tool: 'shell', args: { command: 'ls', workdir: 'sub dir' } }, CTX)[0],
    { tool_name: 'Bash', tool_input: { command: "cd 'sub dir' && ls" }, cls: 'bash', bashCwd: '/work/sub dir' });
});
