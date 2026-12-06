/**
 * T-2126 / ADR-237 D3 — the steer hook decision table, exhaustively.
 *
 * Every (tool class × steered × approval level × permission mode) cell is
 * checked against the table in the ADR. The table is pure: the listener turns
 * `pass` into `{}`, `deny` into a deny, `ask` into the CLI's own prompt and
 * `ask_starter` into a starter-only question answered by the listener.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import {
  decideSteerTool, STEER_HOOK_ASK_PROVEN, STEER_TAINT_FREE_TOOLS, STEER_TAINT_REFUSED_TOOLS, steerHookOutput,
  steerApprovalLevel, steerHookTimeoutSeconds,
} from './steer-taint.js';
import type { SteerApprovalLevel } from './steer-taint.js';

const MODES = ['default', 'plan', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto', null] as const;
const LEVELS: SteerApprovalLevel[] = ['off', 'forced'];
const MUTATING = ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'Monitor', 'SomeFutureTool'];
const STARTER_ONLY = ['mcp__github__create_issue', 'mcp__x'];
const INTERACTIVE = ['AskUserQuestion', 'ExitPlanMode'];

test('G6 was proven on the real CLI: an `ask` reaches canUseTool despite an allow rule', () => {
  assert.equal(STEER_HOOK_ASK_PROVEN, true);
});

test('acceptance 10: an un-steered turn passes every tool in every mode and level', () => {
  for (const toolName of [...MUTATING, ...STARTER_ONLY, ...INTERACTIVE, ...STEER_TAINT_REFUSED_TOOLS, 'Read', 42, undefined]) {
    for (const permissionMode of MODES) {
      for (const approval of LEVELS) {
        assert.equal(decideSteerTool({ toolName, steered: false, approval, permissionMode }), 'pass',
          `${String(toolName)} ${permissionMode} ${approval}`);
      }
    }
  }
});

test('steered: the read-only allowlist passes in every mode and level', () => {
  assert.deepEqual([...STEER_TAINT_FREE_TOOLS].sort(), ['Glob', 'Grep', 'Read', 'TodoWrite']);
  for (const toolName of STEER_TAINT_FREE_TOOLS) {
    for (const permissionMode of MODES) {
      for (const approval of LEVELS) assert.equal(decideSteerTool({ toolName, steered: true, approval, permissionMode }), 'pass');
    }
  }
});

test('acceptance 4: steered Agent/Task/Workflow are denied outright, whatever the mode', () => {
  for (const toolName of STEER_TAINT_REFUSED_TOOLS) {
    for (const permissionMode of MODES) {
      for (const approval of LEVELS) assert.equal(decideSteerTool({ toolName, steered: true, approval, permissionMode }), 'deny');
    }
  }
});

test('steered mcp__* always asks the starter; AskUserQuestion/ExitPlanMode use the CLI prompt (starter-only)', () => {
  for (const permissionMode of MODES) {
    for (const approval of LEVELS) {
      for (const toolName of STARTER_ONLY) {
        assert.equal(decideSteerTool({ toolName, steered: true, approval, permissionMode }), 'ask_starter', toolName);
      }
      for (const toolName of INTERACTIVE) {
        assert.equal(decideSteerTool({ toolName, steered: true, approval, permissionMode }), 'ask', toolName);
      }
    }
  }
});

test('steered mutating tool: approval forced (D4) asks the starter in every mode', () => {
  for (const toolName of MUTATING) {
    for (const permissionMode of MODES) {
      assert.equal(decideSteerTool({ toolName, steered: true, approval: 'forced', permissionMode }), 'ask_starter');
    }
  }
});

test('the approval level is forced or off; no member setting feeds it', () => {
  assert.equal(steerApprovalLevel(true), 'forced');
  assert.equal(steerApprovalLevel(false), 'off');
  assert.equal(steerApprovalLevel.length, 1);
});

test('steered mutating tool, approval off: default/plan use `ask`; any auto-approving mode asks the starter', () => {
  for (const toolName of MUTATING) {
    for (const permissionMode of ['default', 'plan', null] as const) {
      assert.equal(decideSteerTool({ toolName, steered: true, approval: 'off', permissionMode }), 'ask');
      assert.equal(decideSteerTool({ toolName, steered: true, approval: 'off', permissionMode, askSupported: false }),
        'ask_starter', 'without G6 the listener asks the starter itself');
    }
    for (const permissionMode of ['acceptEdits', 'bypassPermissions', 'dontAsk', 'auto', 'unknown-mode']) {
      assert.equal(decideSteerTool({ toolName, steered: true, approval: 'off', permissionMode }), 'ask_starter', permissionMode);
    }
  }
});

test('steered: a missing or non-string tool name is denied', () => {
  for (const toolName of [undefined, null, 7, {}]) {
    assert.equal(decideSteerTool({ toolName, steered: true, approval: 'off', permissionMode: 'default' }), 'deny');
  }
});

test('the table covers every tool the installed SDK declares: only the allowlist passes when steered', () => {
  const require = createRequire(import.meta.url);
  const dts = readFileSync(path.join(path.dirname(require.resolve('@anthropic-ai/claude-agent-sdk')), 'sdk-tools.d.ts'), 'utf8');
  const rename: Record<string, string> = { FileEdit: 'Edit', FileRead: 'Read', FileWrite: 'Write', Mcp: 'mcp__server__tool' };
  const names = [...dts.matchAll(/export (?:interface|type) ([A-Za-z]+)Input\b/gu)].map(m => rename[m[1]] ?? m[1]);
  assert.ok(names.length >= 30, `expected the SDK tool catalog, found ${names.length}`);
  const free = [...new Set(names)].filter(toolName => (
    decideSteerTool({ toolName, steered: true, approval: 'off', permissionMode: 'bypassPermissions' }) === 'pass'));
  assert.deepEqual(free.sort(), ['Glob', 'Grep', 'Read', 'TodoWrite']);
});

test('hook outputs: pass is {}, every other decision is explicit', () => {
  assert.deepEqual(steerHookOutput('pass'), {});
  assert.deepEqual(steerHookOutput('ask'), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
  assert.equal(steerHookOutput('allow').hookSpecificOutput?.permissionDecision, 'allow');
  const denied = steerHookOutput('deny', 'why');
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(denied.hookSpecificOutput?.permissionDecisionReason, 'why');
});

test('hook timeout always exceeds the approval wait (a CLI timeout can never fail open)', () => {
  for (const ms of [1, 80, 55_000, 120_000, 600_000]) assert.ok(steerHookTimeoutSeconds(ms) * 1000 > ms, String(ms));
});
