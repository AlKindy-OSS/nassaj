/**
 * ADR-268 §3 / §4a (S2): L1 for OpenCode 2 is a `permissions` ruleset per agent inside the
 * inline config. Measured on 2.6.4: a member's agent-level rules beat a top-level inline deny,
 * an agent-level inline deny wins, the last matching rule wins, `edit` covers write and patch,
 * and a denied tool id disappears from the model's tool list.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { OPENCODE2_TOOL_MAP } from '../../permission-parity/opencode2-claude-tools.js';
import { OPENCODE2_DENY_ONLY_AGENTS, OPENCODE2_FULL_RULE_AGENTS, emitOpenCode2Rules } from '../opencode2-rule-emitter.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../../../modules/providers/list/opencode/adapter/gen2/__fixtures__/opencode-2.6.4');
const ALLOW_ALL = { action: '*', resource: '*', effect: 'allow' };
const deny = (action: string, resource = '*') => ({ action, resource, effect: 'deny' });
type Rule = { action: string; resource: string; effect: string };
const tail = (rules: Rule[], from: number) => rules.slice(from);
const ALWAYS = [deny('execute'), ...OPENCODE2_TOOL_MAP.catalog.map((tool: string) => deny(tool))];

test('the emitter knows every agent the 2.6.4 binary lists', () => {
  const agents = (JSON.parse(fs.readFileSync(path.join(FIXTURES, 'agents.json'), 'utf8')) as Array<{ id: string }>).map((a) => a.id);
  const known = [...OPENCODE2_FULL_RULE_AGENTS, ...OPENCODE2_DENY_ONLY_AGENTS];
  assert.deepEqual(agents.filter((id) => !known.includes(id)), []);
  assert.deepEqual(Object.keys(emitOpenCode2Rules({ plan: false, rules: [] }).agents).sort(), [...known].sort());
});

test('full agents: allow-all, external_directory allow, then denies last; execute and catalog always denied', () => {
  const { agents } = emitOpenCode2Rules({ plan: false, rules: [] });
  for (const name of OPENCODE2_FULL_RULE_AGENTS) {
    assert.deepEqual(agents[name].permissions, [ALLOW_ALL, { action: 'external_directory', resource: '*', effect: 'allow' }, ...ALWAYS]);
  }
  for (const name of OPENCODE2_DENY_ONLY_AGENTS) assert.deepEqual(agents[name].permissions, ALWAYS, name);
});

test('Claude deny rules: tool denies renamed, Bash patterns under shell, ask rules not translated', () => {
  const rules = [
    { tool: 'webfetch', kind: 'tool', match: null, pattern: null, effect: 'deny' },
    { tool: 'task', kind: 'tool', match: null, pattern: null, effect: 'deny' },
    { tool: 'bash', kind: 'bash', match: 'prefix', pattern: 'git push', effect: 'deny' },
    { tool: 'bash', kind: 'bash', match: 'glob', pattern: 'rm *', effect: 'deny' },
    { tool: 'edit', kind: 'tool', match: null, pattern: null, effect: 'ask' },
  ];
  const build = emitOpenCode2Rules({ plan: false, rules }).agents.build.permissions as Rule[];
  assert.deepEqual(tail(build, 2 + ALWAYS.length), [deny('webfetch'), deny('subagent'), deny('shell', 'git push'),
    deny('shell', 'git push *'), deny('shell', 'rm *'), deny('shell', 'rm')]);
});

test('a bare Bash deny denies the whole shell tool and drops its patterns', () => {
  const rules = [
    { tool: 'bash', kind: 'bash', match: 'exact', pattern: 'ls', effect: 'deny' },
    { tool: 'bash', kind: 'tool', match: null, pattern: null, effect: 'deny' },
  ];
  const build = emitOpenCode2Rules({ plan: false, rules }).agents.build.permissions as Rule[];
  assert.deepEqual(tail(build, 2 + ALWAYS.length), [deny('shell')]);
});

test('plan: edit and shell denied explicitly, last, on every agent', () => {
  const { agents } = emitOpenCode2Rules({ plan: true, rules: [] });
  for (const permissions of Object.values(agents).map((agent) => agent.permissions as Rule[])) {
    assert.deepEqual(permissions.slice(-2), [deny('edit'), deny('shell')]);
  }
});
