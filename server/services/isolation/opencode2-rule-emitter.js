/**
 * ADR-268 §3 / §4a: Claude rule IR → OpenCode 2's L1, a `permissions` ruleset written per agent
 * inside OPENCODE_CONFIG_CONTENT (`{ agents: { <id>: { permissions: [...] } } }`).
 *
 * Content is what OpenCode 1 gets (opencode-rule-emitter.js) in the gen-2 shape: allow-all,
 * Claude's deny rules (`bash` → `shell`, `task` → `subagent`; Bash patterns as `shell`
 * resources), the plan block, and since gen 2 also `execute` and the catalog tools by name.
 * Measured on 2.6.4: a member's agent-level rules beat a top-level inline rule while an
 * agent-level inline rule wins, and the last matching rule wins, so the rules go under each
 * agent and the denies come last. `external_directory` is written as `allow` explicitly, so
 * the value is Nassaj's and not a vendor default (strict parity: the engine decides paths).
 *
 * Agents whose own rules end in a deny-all (explore, compaction, title, summary) get the
 * denies only: an allow-all there would widen them.
 */
import { OPENCODE2_TOOL_MAP } from '../permission-parity/opencode2-claude-tools.js';

import { bashPatternsFor } from './opencode-rule-emitter.js';

/** Tool-using agents of 2.6.4 that get the whole ruleset. */
export const OPENCODE2_FULL_RULE_AGENTS = Object.freeze(['build', 'plan', 'general']);
/** Agents of 2.6.4 with a restrictive built-in set: denies only. */
export const OPENCODE2_DENY_ONLY_AGENTS = Object.freeze(['explore', 'compaction', 'title', 'summary']);

/** OpenCode 1 permission id → OpenCode 2 action (the vendor's own rename table). */
const ACTION = Object.freeze({ bash: 'shell', task: 'subagent', apply_patch: 'patch' });
const rule = (action, resource, effect) => ({ action, resource, effect });
const deny = (action, resource = '*') => rule(action, resource, 'deny');

/** Claude's deny rules as gen-2 denies (a bare Bash deny replaces every shell pattern). */
function claudeDenies(rules) {
  const tools = [];
  const patterns = [];
  let shellDenied = false;
  for (const entry of rules.filter((r) => r.effect === 'deny')) {
    const action = ACTION[entry.tool] ?? entry.tool;
    if (entry.kind === 'tool') {
      if (action === 'shell') shellDenied = true;
      if (!tools.includes(action)) tools.push(action);
      continue;
    }
    for (const pattern of bashPatternsFor(entry)) if (!patterns.includes(pattern)) patterns.push(pattern);
  }
  return [...tools.map((action) => deny(action)), ...(shellDenied ? [] : patterns.map((pattern) => deny('shell', pattern)))];
}

/**
 * @param {{ plan: boolean, rules: Array<{ tool: string, kind: string, match: string|null,
 *   pattern: string|null, effect: 'deny'|'ask' }> }} input
 * @returns {{ agents: Record<string, { permissions: Array<{ action: string, resource: string, effect: string }> }> }}
 */
export function emitOpenCode2Rules({ plan, rules }) {
  const denies = [
    deny('execute'),
    ...OPENCODE2_TOOL_MAP.catalog.map((tool) => deny(tool)),
    ...claudeDenies(rules),
    ...(plan ? [deny('edit'), deny('shell')] : []),
  ];
  const full = [rule('*', '*', 'allow'), rule('external_directory', '*', 'allow'), ...denies];
  const agents = {};
  for (const name of OPENCODE2_FULL_RULE_AGENTS) agents[name] = { permissions: full.map((r) => ({ ...r })) };
  for (const name of OPENCODE2_DENY_ONLY_AGENTS) agents[name] = { permissions: denies.map((r) => ({ ...r })) };
  return { agents };
}
